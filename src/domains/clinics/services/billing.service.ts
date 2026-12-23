import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import * as crypto from 'crypto';
import { ClinicsSupabaseService } from './clinics-supabase.service';
import { ClinicsUtilsService } from './clinics-utils.service';
import { ImportLocalStoreService } from './import-local-store.service';
import { TenantContext } from '../../../infrastructure/context/tenant.context';
import {
    BatchUpsertBillingDto,
    BillingChatCommandDto,
    BillingImportCommitDto,
    BillingImportPreviewDto,
    BillingImportRowDto,
    BillingLedgerRowDto,
    BillingPaymentMode,
    BillingPaymentStatus,
    BulkUpsertServiceCatalogDto,
    RecordBillingPaymentDto,
    UpsertServiceCatalogItemDto,
} from '../dto/billing.dto';

export interface BillingGridMutation {
    action: 'add_row' | 'update_row' | 'filter' | 'mark_paid';
    target_id?: string;
    row?: Partial<BillingLedgerRowDto> & { line_total?: number };
    filter?: { status?: string; search?: string };
    summary: string;
}

const DEFAULT_CATALOG = [
    { id: 'cat-ivf-consult', name: 'IVF Specialist Consultation', category: 'IVF', default_price: 1200, tax_pct: 0 },
    { id: 'cat-gyn-consult', name: 'Gynaecology Consultation', category: 'Gynaecology', default_price: 800, tax_pct: 0 },
    { id: 'cat-anc', name: 'Antenatal Checkup (ANC)', category: 'Gynaecology', default_price: 700, tax_pct: 0 },
    { id: 'cat-tvs', name: 'Follicular Study (TVS)', category: 'IVF', default_price: 1500, tax_pct: 0 },
    { id: 'cat-obs-usg', name: 'Obstetric Ultrasound', category: 'Imaging', default_price: 1800, tax_pct: 0 },
    { id: 'cat-amh', name: 'AMH Hormone Test', category: 'Lab', default_price: 2200, tax_pct: 5 },
    { id: 'cat-bhcg', name: 'Beta-hCG Test', category: 'Lab', default_price: 750, tax_pct: 5 },
    { id: 'cat-semen', name: 'Semen Analysis', category: 'Andrology', default_price: 900, tax_pct: 0 },
    { id: 'cat-iui', name: 'IUI Procedure', category: 'IVF', default_price: 12000, tax_pct: 0 },
    { id: 'cat-opu', name: 'Oocyte Pick-Up (OPU)', category: 'IVF', default_price: 45000, tax_pct: 0 },
    { id: 'cat-et', name: 'Embryo Transfer (ET)', category: 'IVF', default_price: 25000, tax_pct: 0 },
];

@Injectable()
export class BillingService {
    private readonly logger = new Logger(BillingService.name);

    constructor(
        private readonly supabaseService: ClinicsSupabaseService,
        private readonly utils: ClinicsUtilsService,
        private readonly importLocalStore: ImportLocalStoreService,
    ) { }

    private computeLineTotal(row: BillingLedgerRowDto): number {
        const qty = Number(row.quantity || 0);
        const price = Number(row.unit_price || 0);
        const discount = Math.min(15, Math.max(0, Number(row.discount_pct || 0)));
        const tax = Number(row.tax_pct || 0);
        const discounted = qty * price * (1 - discount / 100);
        return Math.round(discounted * (1 + tax / 100) * 100) / 100;
    }

    private getMonthBounds(month?: string): { startDate: string; nextMonthStartDate: string } | null {
        if (!month || month === 'all') return null;
        const m = month.trim().match(/^(\d{4})-(\d{2})$/);
        if (!m) return null;
        const year = Number(m[1]);
        const mon = Number(m[2]);
        if (mon < 1 || mon > 12) return null;
        const startDate = `${m[1]}-${m[2]}-01`;
        const nextYear = mon === 12 ? year + 1 : year;
        const nextMon = mon === 12 ? 1 : mon + 1;
        const nextMonthStartDate = `${nextYear}-${String(nextMon).padStart(2, '0')}-01`;
        return { startDate, nextMonthStartDate };
    }

    private parseBillDateFromNotes(notes?: string | null): string | null {
        if (!notes) return null;
        const match = String(notes).match(/\[BILL_DATE:(\d{4}-\d{2}-\d{2})\]/);
        return match ? match[1] : null;
    }

    async getLedger(clinicId: string, filters: { status?: string; search?: string; scope?: string; month?: string }) {
        const client = this.supabaseService.getClient();
        const { ids: orgIds, branchMap, organizationId } = await this.utils.getOrgClinicScope(client);
        const targetIds =
            filters.scope === 'org' && orgIds.length > 0
                ? orgIds
                : [clinicId];
        const monthBounds = this.getMonthBounds(filters.month);
        const safeSearch = filters.search
            ? filters.search
                .trim()
                .replace(/\s*\[[^\]]*\]\s*$/, '')
                .replace(/\s*\([^)]*\)\s*$/, '')
                .replace(/[,\.()"]/g, '')
                .trim()
            : '';

        let liveQuery = client
            .from('billing_ledger')
            .select('*')
            .in('clinic_id', targetIds)
            .order('bill_date', { ascending: false })
            .order('created_at', { ascending: false })
            .limit(2000);

        if (monthBounds && process.env.LOCAL_IMPORT_SANDBOX !== 'true') {
            liveQuery = liveQuery.gte('bill_date', monthBounds.startDate).lt('bill_date', monthBounds.nextMonthStartDate);
        }

        if (filters.status && filters.status !== 'all') {
            liveQuery = liveQuery.eq('status', filters.status);
        }
        if (safeSearch) {
            liveQuery = liveQuery.or(
                `patient_name.ilike.%${safeSearch}%,service_name.ilike.%${safeSearch}%,invoice_number.ilike.%${safeSearch}%`,
            );
        }

        const dumpQuery: any = Promise.resolve({ data: [], error: null });

        const [liveRes, dumpRes] = await Promise.all([liveQuery, dumpQuery]);
        if (liveRes.error) {
            this.logger.warn(`getLedger query failed: ${liveRes.error.message}`);
        }
        if (dumpRes.error) {
            this.logger.warn(`opdesk_billing_dump query failed: ${dumpRes.error.message}`);
        }

        const liveRows = (liveRes.data || [])
            .map((r: any) => {
                const resolvedBillDate =
                    r.bill_date ||
                    this.importLocalStore.getBillDate(r.id) ||
                    this.parseBillDateFromNotes(r.notes) ||
                    (r.created_at ? String(r.created_at).slice(0, 10) : null) ||
                    (r.updated_at ? String(r.updated_at).slice(0, 10) : null);
                return {
                    ...r,
                    bill_date: resolvedBillDate,
                    branch_code: branchMap[r.clinic_id]?.branch_code || null,
                    branch_name: branchMap[r.clinic_id]?.name || null,
                };
            })
            .filter((r: any) => {
                if (!monthBounds) return true;
                if (!r.bill_date) return false;
                const d = String(r.bill_date).slice(0, 10);
                return d >= monthBounds.startDate && d < monthBounds.nextMonthStartDate;
            });

        const qLower = filters.search?.trim().toLowerCase() || '';
        const dumpRows = (dumpRes.data || [])
            .map((r: any) => ({
                id: r.id,
                invoice_number: r.sparta_patient_id || String(r.id || '').slice(0, 8),
                patient_id: null,
                patient_name: r.patient_name || 'Patient',
                service_name: [r.service, r.sub_service].filter(Boolean).join(' - ') || 'OP Billing',
                category: r.billing_category || 'General',
                quantity: 1,
                unit_price: Number(r.amount || 0),
                discount_pct: 0,
                tax_pct: 0,
                line_total: Number(r.amount || 0),
                paid_amount: Number(r.amount || 0),
                status: BillingPaymentStatus.PAID,
                payment_mode: (String(r.payment_mode || '').toLowerCase() as any) || '',
                bill_date: r.app_date
                    ? String(r.app_date).slice(0, 10)
                    : monthBounds
                        ? null
                        : r.bill_date || r.billing_date || r.invoice_date || r.visit_date || r.date || r.created_at || null,
                notes: r.row_remark || 'Imported Sparta Billing',
            }))
            .filter((row: any) => {
                if (filters.status && filters.status !== 'all' && row.status !== filters.status) return false;
                if (monthBounds) {
                    if (!row.bill_date) return false;
                    const d = String(row.bill_date).slice(0, 10);
                    if (d < monthBounds.startDate || d >= monthBounds.nextMonthStartDate) return false;
                }
                if (
                    qLower &&
                    !row.patient_name.toLowerCase().includes(qLower) &&
                    !row.service_name.toLowerCase().includes(qLower) &&
                    !String(row.invoice_number).toLowerCase().includes(qLower)
                ) {
                    return false;
                }
                return true;
            });

        const combined = [...liveRows, ...dumpRows].sort((a: any, b: any) => {
            const da = String(a.bill_date || '');
            const db = String(b.bill_date || '');
            return db.localeCompare(da);
        });

        const summary = combined.reduce(
            (acc: { grand: number; paid: number; due: number; count: number }, r: any) => {
                const total = Number(r.line_total || 0);
                acc.grand += total;
                acc.count += 1;
                if (r.status === BillingPaymentStatus.PAID) acc.paid += total;
                else if (r.status !== BillingPaymentStatus.VOID) acc.due += Math.max(0, total - Number(r.paid_amount || 0));
                return acc;
            },
            { grand: 0, paid: 0, due: 0, count: 0 },
        );

        return { success: true, data: combined, summary };
    }

    async batchUpsert(clinicId: string, dto: BatchUpsertBillingDto) {
        const client = this.supabaseService.getClient();

        if (dto.deleted_ids?.length) {
            const { error: delError } = await client
                .from('billing_ledger')
                .delete()
                .eq('clinic_id', clinicId)
                .in('id', dto.deleted_ids);
            if (delError) {
                return { success: false, error: delError.message };
            }
        }

        if (!dto.rows?.length) {
            return { success: true, data: [] };
        }

        for (const row of dto.rows) {
            if (Number(row.discount_pct || 0) > 15) {
                throw new HttpException(
                    { success: false, error: 'Discount cannot exceed 15%' },
                    HttpStatus.BAD_REQUEST,
                );
            }
        }

        const { branchMap } = await this.utils.getOrgClinicScope(client);
        const branchCode = branchMap[clinicId]?.branch_code || 'OP';
        const batchInvoiceByPatientDate = new Map<string, string>();

        const payload = await Promise.all(
            dto.rows.map(async (row) => {
                const lineTotal = this.computeLineTotal(row);
                const paidAmount = row.status === BillingPaymentStatus.PAID ? lineTotal : Number(row.paid_amount || 0);
                const billDate = row.bill_date ? String(row.bill_date).slice(0, 10) : new Date().toISOString().slice(0, 10);

                let invoiceNumber = row.invoice_number;
                if (!invoiceNumber) {
                    const invKey = `${String(row.patient_name || '').trim().toLowerCase()}|${billDate}`;
                    if (batchInvoiceByPatientDate.has(invKey)) {
                        invoiceNumber = batchInvoiceByPatientDate.get(invKey)!;
                    } else {
                        if (process.env.LOCAL_IMPORT_SANDBOX === 'true') {
                            const [inv] = await this.importLocalStore.allocateDailyInvoices([{ clinicId, branchCode, billDate }]);
                            invoiceNumber = inv;
                        } else {
                            const { data: inv, error: rpcErr } = await client.rpc('next_daily_invoice_seq', {
                                p_clinic_id: clinicId,
                                p_bill_date: billDate,
                            });
                            if (rpcErr || !inv) {
                                const [fallback] = await this.importLocalStore.allocateDailyInvoices([{ clinicId, branchCode, billDate }]);
                                invoiceNumber = fallback;
                            } else {
                                invoiceNumber = inv as string;
                            }
                        }
                        batchInvoiceByPatientDate.set(invKey, invoiceNumber);
                    }
                }

                return {
                    id: row.id || randomUUID(),
                    clinic_id: clinicId,
                    invoice_number: invoiceNumber,
                    patient_id: row.patient_id || null,
                    patient_name: row.patient_name,
                    service_name: row.service_name,
                    category: row.category || 'General',
                    quantity: row.quantity,
                    unit_price: row.unit_price,
                    discount_pct: row.discount_pct ?? 0,
                    tax_pct: row.tax_pct ?? 0,
                    line_total: lineTotal,
                    paid_amount: paidAmount,
                    bill_date: billDate,
                    status: row.status || (paidAmount >= lineTotal && lineTotal > 0 ? BillingPaymentStatus.PAID : BillingPaymentStatus.UNPAID),
                    payment_mode: row.payment_mode || null,
                    notes: row.notes || null,
                    updated_at: new Date().toISOString(),
                };
            }),
        );

        const { data, error } = await client
            .from('billing_ledger')
            .upsert(payload, { onConflict: 'id' })
            .select();

        if (error) {
            this.logger.error(`batchUpsert failed: ${error.message}`);
            return { success: false, error: error.message };
        }

        const billDateEntries = (data || [])
            .map((saved: any, idx: number) => {
                const bd = dto.rows[idx]?.bill_date;
                return bd && saved?.id ? { ledgerId: saved.id, billDate: String(bd).slice(0, 10) } : null;
            })
            .filter(Boolean) as Array<{ ledgerId: string; billDate: string }>;
        if (billDateEntries.length > 0) {
            await this.importLocalStore.setBillDates(billDateEntries);
        }

        return { success: true, data: data || [] };
    }

    async recordPayment(clinicId: string, dto: RecordBillingPaymentDto) {
        const client = this.supabaseService.getClient();
        const { ids: orgIds } = await this.utils.getOrgClinicScope(client);
        const allowedClinicIds = orgIds.length > 0 ? orgIds : [clinicId];

        const { data: existing, error: fetchError } = await client
            .from('billing_ledger')
            .select('*')
            .in('clinic_id', allowedClinicIds)
            .eq('id', dto.invoice_id)
            .single();

        if (fetchError || !existing) {
            return { success: false, error: fetchError?.message || 'Invoice row not found' };
        }

        const expectedPaid = Number(existing.paid_amount || 0);
        const newPaid = expectedPaid + Number(dto.amount);
        const total = Number(existing.line_total || 0);
        const status =
            newPaid >= total ? BillingPaymentStatus.PAID : newPaid > 0 ? BillingPaymentStatus.PARTIAL : BillingPaymentStatus.UNPAID;

        // Optimistic lock on paid_amount prevents concurrent double-payment overwrites
        const { data, error } = await client
            .from('billing_ledger')
            .update({
                paid_amount: newPaid,
                status,
                payment_mode: dto.mode,
                updated_at: new Date().toISOString(),
            })
            .eq('id', dto.invoice_id)
            .eq('paid_amount', expectedPaid)
            .select()
            .maybeSingle();

        if (error) {
            return { success: false, error: error.message };
        }
        if (!data) {
            throw new HttpException(
                { success: false, error: 'Payment conflict detected. Please refresh and try again.' },
                HttpStatus.CONFLICT,
            );
        }
        return { success: true, data };
    }

    async getCatalog(
        clinicId: string,
        filters?: { item_kind?: string; service_type?: string; search?: string } | string,
    ) {
        const normalizedFilters =
            typeof filters === 'string' ? { search: filters } : (filters || {});

        const client = this.supabaseService.getClient();
        const { organizationId } = await this.utils.getOrgClinicScope(client);

        if (organizationId) {
            let query = client
                .from('opdesk_org_service_catalog')
                .select('id, organization_id, item_kind, service_type, service_name, service_cost, max_discount_pct, tax_pct, is_billable, is_active')
                .eq('organization_id', organizationId)
                .eq('is_active', true)
                .order('service_type', { ascending: true })
                .order('service_name', { ascending: true })
                .limit(2000);

            if (normalizedFilters.item_kind) {
                query = query.eq('item_kind', normalizedFilters.item_kind.toUpperCase());
            }
            if (normalizedFilters.service_type) {
                query = query.eq('service_type', normalizedFilters.service_type);
            }
            if (normalizedFilters.search?.trim()) {
                const safeQ = normalizedFilters.search.trim().replace(/[,\.()"]/g, '');
                if (safeQ) {
                    query = query.or(`service_name.ilike.%${safeQ}%,service_type.ilike.%${safeQ}%`);
                }
            }

            const { data, error } = await query;
            if (!error && data && data.length > 0) {
                const mapped = data.map((item: any) => ({
                    ...item,
                    name: item.service_name,
                    category: item.service_type,
                    default_price: Number(item.service_cost || 0),
                }));
                return { success: true, data: mapped };
            }
        }

        const q = normalizedFilters.search?.toLowerCase() || '';
        const fallback = DEFAULT_CATALOG
            .filter((item) => !q || item.name.toLowerCase().includes(q) || item.category.toLowerCase().includes(q))
            .map((item) => ({
                ...item,
                item_kind: item.category === 'IVF' ? 'TREATMENT' : 'ADDON',
                service_type: item.category,
                service_name: item.name,
                service_cost: item.default_price,
                max_discount_pct: 15,
                is_billable: true,
            }));
        return { success: true, data: fallback };
    }

    async upsertCatalogItem(dto: UpsertServiceCatalogItemDto) {
        const client = this.supabaseService.getClient();
        const { organizationId } = await this.utils.getOrgClinicScope(client);
        if (!organizationId) {
            throw new HttpException({ success: false, error: 'Organization context missing' }, HttpStatus.BAD_REQUEST);
        }

        const payload: any = {
            ...(dto.id ? { id: dto.id } : {}),
            organization_id: organizationId,
            item_kind: dto.item_kind,
            service_type: dto.service_type.trim(),
            service_name: dto.service_name.trim(),
            service_cost: Number(dto.service_cost || 0),
            max_discount_pct: Math.min(15, Math.max(0, Number(dto.max_discount_pct ?? 15))),
            tax_pct: Number(dto.tax_pct ?? 0),
            is_billable: dto.is_billable ?? true,
            is_active: dto.is_active ?? true,
            updated_at: new Date().toISOString(),
        };

        const { data, error } = await client
            .from('opdesk_org_service_catalog')
            .upsert(payload, { onConflict: 'id' })
            .select()
            .single();

        if (error) {
            throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        }
        return { success: true, data };
    }

    async bulkUpsertCatalog(dto: BulkUpsertServiceCatalogDto) {
        const client = this.supabaseService.getClient();
        const { organizationId } = await this.utils.getOrgClinicScope(client);
        if (!organizationId) {
            throw new HttpException({ success: false, error: 'Organization context missing' }, HttpStatus.BAD_REQUEST);
        }

        const dedupedMap = new Map<string, any>();
        for (const item of dto.items || []) {
            const serviceType = (item.service_type || '').trim();
            const serviceName = (item.service_name || '').trim();
            const cost = Number(item.service_cost || 0);
            if (!serviceType || !serviceName || cost <= 0) continue;
            const key = `${serviceType.toLowerCase()}|${serviceName.toLowerCase()}`;
            dedupedMap.set(key, {
                organization_id: organizationId,
                item_kind: item.item_kind,
                service_type: serviceType,
                service_name: serviceName,
                service_cost: cost,
                max_discount_pct: Math.min(15, Math.max(0, Number(item.max_discount_pct ?? 15))),
                tax_pct: Number(item.tax_pct ?? 0),
                is_billable: true,
                is_active: true,
                updated_at: new Date().toISOString(),
            });
        }

        const rows = Array.from(dedupedMap.values());
        if (rows.length === 0) {
            return { success: true, inserted: 0, data: [] };
        }

        const { data, error } = await client
            .from('opdesk_org_service_catalog')
            .insert(rows)
            .select('id');

        if (error) {
            throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        }
        return { success: true, inserted: (data || []).length, data };
    }

    async deactivateCatalogItem(id: string) {
        const client = this.supabaseService.getClient();
        const { organizationId } = await this.utils.getOrgClinicScope(client);
        if (!organizationId) {
            throw new HttpException({ success: false, error: 'Organization context missing' }, HttpStatus.BAD_REQUEST);
        }

        const { data, error } = await client
            .from('opdesk_org_service_catalog')
            .update({ is_active: false, updated_at: new Date().toISOString() })
            .eq('id', id)
            .eq('organization_id', organizationId)
            .select('id, is_active')
            .maybeSingle();

        if (error || !data) {
            throw new HttpException({ success: false, error: error?.message || 'Catalog item not found' }, HttpStatus.NOT_FOUND);
        }
        return { success: true, data };
    }

    async parseChatCommand(_clinicId: string, dto: BillingChatCommandDto): Promise<{ success: boolean; mutations: BillingGridMutation[] }> {
        const text = dto.command.trim();
        const lower = text.toLowerCase();
        const mutations: BillingGridMutation[] = [];

        // 1. Filter intent: "show unpaid", "filter paid", "search ramesh"
        if (lower.startsWith('show ') || lower.startsWith('filter ')) {
            const status = ['unpaid', 'paid', 'partial', 'void', 'all'].find((s) => lower.includes(s));
            mutations.push({
                action: 'filter',
                filter: { status: status || 'all' },
                summary: `Filter ledger by status: ${status || 'all'}`,
            });
            return { success: true, mutations };
        }

        // 2. Mark paid intent: "mark paid via upi"
        if (lower.includes('mark') && lower.includes('paid') && dto.selected_row_ids?.length) {
            const mode = (Object.values(BillingPaymentMode).find((m) => lower.includes(m)) || BillingPaymentMode.CASH) as BillingPaymentMode;
            for (const targetId of dto.selected_row_ids) {
                mutations.push({
                    action: 'mark_paid',
                    target_id: targetId,
                    row: { status: BillingPaymentStatus.PAID, payment_mode: mode },
                    summary: `Mark selected row paid via ${mode.toUpperCase()}`,
                });
            }
            return { success: true, mutations };
        }

        // 3. Bill/Add intent: "bill Ramesh 2x Consultation 10% discount paid via upi"
        const discountMatch = lower.match(/(\d+(?:\.\d+)?)\s*%\s*discount/);
        const discountPct = discountMatch ? Math.min(15, Math.max(0, Number(discountMatch[1]))) : 0;

        const qtyMatch = lower.match(/(\d+)\s*x\b/);
        const quantity = qtyMatch ? Number(qtyMatch[1]) : 1;

        const mode = Object.values(BillingPaymentMode).find((m) => lower.includes(m)) as BillingPaymentMode | undefined;
        const isPaid = lower.includes('paid') || Boolean(mode);

        const patientMatch = text.match(/(?:bill|for|patient)\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)/i);
        const patientName = patientMatch ? patientMatch[1].trim() : 'Walk-in Patient';

        const matchedCatalog = DEFAULT_CATALOG.find((c) => lower.includes(c.name.toLowerCase().split(' ')[0]));
        const serviceName = matchedCatalog ? matchedCatalog.name : 'General Consultation';
        const unitPrice = matchedCatalog ? matchedCatalog.default_price : 500;
        const taxPct = matchedCatalog ? matchedCatalog.tax_pct : 0;

        const row: BillingLedgerRowDto = {
            patient_name: patientName,
            service_name: serviceName,
            category: matchedCatalog?.category || 'General',
            quantity,
            unit_price: unitPrice,
            discount_pct: discountPct,
            tax_pct: taxPct,
            status: isPaid ? BillingPaymentStatus.PAID : BillingPaymentStatus.UNPAID,
            payment_mode: mode,
        };

        mutations.push({
            action: 'add_row',
            row: { ...row, line_total: this.computeLineTotal(row) },
            summary: `Add ${quantity}x ${serviceName} for ${patientName}${discountPct ? ` (${discountPct}% off)` : ''}`,
        });

        return { success: true, mutations };
    }

    private normalizePersonName(name?: string | null): string {
        return String(name || '')
            .toUpperCase()
            .replace(/[^A-Z0-9\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    private isMinorNameVariation(a: string, b: string): boolean {
        const na = this.normalizePersonName(a);
        const nb = this.normalizePersonName(b);
        if (!na || !nb) return false;
        if (na === nb) return true;
        const ta = na.split(' ').filter(Boolean);
        const tb = nb.split(' ').filter(Boolean);
        const [shorter, longer] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
        let matched = 0;
        for (const tok of shorter) {
            if (longer.some((lt) => lt === tok || (tok.length === 1 && lt.startsWith(tok)) || (lt.length === 1 && tok.startsWith(lt)))) {
                matched += 1;
            }
        }
        return matched >= shorter.length && matched >= 1;
    }

    private async loadExistingBillingHashes(client: any, clinicIds: string[]): Promise<Set<string>> {
        const set = new Set<string>();
        if (process.env.LOCAL_IMPORT_SANDBOX === 'true') return set;
        const { data } = await client
            .from('billing_ledger')
            .select('import_hash')
            .in('clinic_id', clinicIds)
            .not('import_hash', 'is', null);
        for (const r of data || []) {
            if (r.import_hash) set.add(r.import_hash);
        }
        return set;
    }

    private computeBillingImportHash(clinicId: string, patientId: string, billDate: string, category: string, mode: string, amount: number): string {
        const raw = `${clinicId}|${patientId}|${billDate}|${category.toUpperCase()}|${mode.toLowerCase()}|${amount.toFixed(2)}`;
        return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
    }

    private async loadAllOrgPatients(client: any, orgIds: string[]) {
        const patients: any[] = [];
        const pageSize = 1000;
        let from = 0;
        while (true) {
            const { data, error } = await client
                .from('opdesk_sakhi_clinic_patients')
                .select('id, uhid, name, mobile, clinic_id, created_at, extra_details')
                .in('clinic_id', orgIds)
                .range(from, from + pageSize - 1);
            if (error) {
                this.logger.warn(`loadAllOrgPatients error: ${error.message}`);
                break;
            }
            if (!data || data.length === 0) break;
            patients.push(...data);
            if (data.length < pageSize) break;
            from += pageSize;
        }

        const byId = new Map<string, any>();
        const byUhid = new Map<string, any>();
        const byLegacyId = new Map<string, any[]>();
        const byName = new Map<string, any[]>();

        for (const p of patients) {
            byId.set(p.id, p);
            if (p.uhid) {
                byUhid.set(String(p.uhid).trim().toUpperCase(), p);
            }
            const extId = p.extra_details?.external_patient_id || p.extra_details?.sparta?.patient_id || '';
            const legacyKeys = [extId].map((k) => String(k || '').trim().toUpperCase()).filter(Boolean);
            for (const lk of new Set(legacyKeys)) {
                const list = byLegacyId.get(lk) || [];
                list.push(p);
                byLegacyId.set(lk, list);
            }
            const norm = this.normalizePersonName(p.name);
            if (norm) {
                const list = byName.get(norm) || [];
                list.push(p);
                byName.set(norm, list);
            }
        }
        return { byId, byUhid, byLegacyId, byName };
    }

    private classifyBillingRows(
        rows: BillingImportRowDto[],
        indexes: { byId: Map<string, any>; byUhid: Map<string, any>; byLegacyId: Map<string, any[]>; byName: Map<string, any[]> },
        branchMode: 'patient_home_branch' | 'target_branch',
        defaultClinicId: string,
        branchMap: Record<string, any>,
        existingDbHashes: Set<string> = new Set(),
    ) {
        const clinicByCode = new Map<string, string>();
        for (const [id, info] of Object.entries(branchMap)) {
            if (info?.branch_code) clinicByCode.set(String(info.branch_code).toUpperCase(), id);
        }

        const green: any[] = [];
        const yellow: any[] = [];
        const red: any[] = [];

        for (const row of rows) {
            const explicitUhid = String(row.uhid || '').trim().toUpperCase();
            const legacyId = String(row.patientId || '').trim().toUpperCase();
            const normName = this.normalizePersonName(row.name);
            const billDate = row.appDate ? String(row.appDate).slice(0, 10) : '';
            const validItems = (row.items || []).filter((it) => Number(it.amount || 0) > 0);

            if (!billDate || !/^\d{4}-\d{2}-\d{2}$/.test(billDate)) {
                red.push({ ...row, status: 'red', reason: 'Missing or invalid App. Date', candidates: [] });
                continue;
            }
            if (!validItems.length) {
                red.push({ ...row, status: 'red', reason: 'No positive payment amounts found on row', candidates: [] });
                continue;
            }
            if (!legacyId && !normName && !row.selectedPatientId) {
                red.push({ ...row, status: 'red', reason: 'Missing both Patient Id and Name', candidates: [] });
                continue;
            }

            let matchedPatient: any = null;
            let status: 'green' | 'yellow' | 'red' = 'red';
            let reason = '';
            let candidates: any[] = [];

            if (row.selectedPatientId && indexes.byId.has(row.selectedPatientId)) {
                matchedPatient = indexes.byId.get(row.selectedPatientId);
                status = 'green';
                reason = 'Resolved by Org Admin';
            } else if (explicitUhid && indexes.byUhid.has(explicitUhid)) {
                const p = indexes.byUhid.get(explicitUhid);
                if (!normName || this.normalizePersonName(p.name) === normName || this.isMinorNameVariation(p.name, row.name || '') || row.confirmedYellow) {
                    matchedPatient = p;
                    status = 'green';
                    reason = this.normalizePersonName(p.name) !== normName && normName ? `Matched by UHID (name variation: "${p.name}")` : '';
                } else {
                    status = 'yellow';
                    reason = `OP Desk UHID "${explicitUhid}" belongs to "${p.name}" (sheet has "${row.name}")`;
                    candidates = [{ id: p.id, uhid: p.uhid, name: p.name, mobile: p.mobile, clinic_id: p.clinic_id }];
                }
            } else if (legacyId && indexes.byUhid.has(legacyId)) {
                const p = indexes.byUhid.get(legacyId);
                if (!normName || this.normalizePersonName(p.name) === normName || this.isMinorNameVariation(p.name, row.name || '') || row.confirmedYellow) {
                    matchedPatient = p;
                    status = 'green';
                } else {
                    status = 'yellow';
                    reason = `OP Desk UHID "${legacyId}" belongs to "${p.name}" (sheet has "${row.name}")`;
                    candidates = [{ id: p.id, uhid: p.uhid, name: p.name, mobile: p.mobile, clinic_id: p.clinic_id }];
                }
            } else if (legacyId) {
                const idMatches = indexes.byLegacyId.get(legacyId) || [];
                if (idMatches.length === 0) {
                    const nameMatches = normName ? indexes.byName.get(normName) || [] : [];
                    if (nameMatches.length === 1 && row.confirmedYellow) {
                        matchedPatient = nameMatches[0];
                        status = 'green';
                        reason = 'Confirmed Name match (legacy ID differed)';
                    } else if (nameMatches.length >= 1) {
                        status = 'yellow';
                        reason = `Patient Id "${legacyId}" not found, but Name matched ${nameMatches.length} existing patient(s)`;
                        candidates = nameMatches.slice(0, 10).map((c) => ({ id: c.id, uhid: c.uhid, name: c.name, mobile: c.mobile, clinic_id: c.clinic_id }));
                    } else {
                        status = 'red';
                        reason = `Patient not found in Patient Master ("${legacyId}" / "${row.name || ''}") — add patient first`;
                    }
                } else if (idMatches.length === 1) {
                    const p = idMatches[0];
                    if (!normName) {
                        if (row.confirmedYellow) {
                            matchedPatient = p;
                            status = 'green';
                            reason = 'Confirmed Patient Id-only match';
                        } else {
                            status = 'yellow';
                            reason = `Name blank in sheet — matched by ID to "${p.name}". Confirm?`;
                            candidates = [{ id: p.id, uhid: p.uhid, name: p.name, mobile: p.mobile, clinic_id: p.clinic_id }];
                        }
                    } else if (this.normalizePersonName(p.name) === normName) {
                        matchedPatient = p;
                        status = 'green';
                    } else if (this.isMinorNameVariation(p.name, row.name || '')) {
                        matchedPatient = p;
                        status = 'green';
                        reason = `Matched by ID (minor name variation: "${p.name}")`;
                    } else if (row.confirmedYellow) {
                        matchedPatient = p;
                        status = 'green';
                        reason = 'Confirmed ID match despite name difference';
                    } else {
                        status = 'yellow';
                        reason = `Patient Id "${legacyId}" belongs to "${p.name}" (sheet has "${row.name}")`;
                        candidates = [{ id: p.id, uhid: p.uhid, name: p.name, mobile: p.mobile, clinic_id: p.clinic_id }];
                    }
                } else {
                    const exact = normName ? idMatches.filter((p) => this.normalizePersonName(p.name) === normName) : [];
                    if (exact.length === 1) {
                        matchedPatient = exact[0];
                        status = 'green';
                    } else {
                        status = 'yellow';
                        reason = `Multiple patients (${idMatches.length}) share Patient Id "${legacyId}" — pick exact patient`;
                        candidates = idMatches.slice(0, 10).map((c) => ({ id: c.id, uhid: c.uhid, name: c.name, mobile: c.mobile, clinic_id: c.clinic_id }));
                    }
                }
            } else {
                const nameMatches = indexes.byName.get(normName) || [];
                if (nameMatches.length === 1) {
                    matchedPatient = nameMatches[0];
                    status = 'green';
                    reason = 'Matched by unique Name (no Patient Id in sheet)';
                } else if (nameMatches.length > 1) {
                    status = 'yellow';
                    reason = `Multiple patients (${nameMatches.length}) named "${row.name}" — pick exact patient`;
                    candidates = nameMatches.slice(0, 10).map((c) => ({ id: c.id, uhid: c.uhid, name: c.name, mobile: c.mobile, clinic_id: c.clinic_id }));
                } else {
                    status = 'red';
                    reason = `Patient "${row.name}" not found in Patient Master — add patient first`;
                }
            }

            // Check Bill Date vs Patient Registration Date (extra_details.reg_date or created_at)
            if (status === 'green' && matchedPatient && !row.confirmedYellow && !row.selectedPatientId) {
                const regDateRaw = matchedPatient.extra_details?.reg_date || matchedPatient.created_at;
                const regDate = regDateRaw ? String(regDateRaw).slice(0, 10) : null;
                if (regDate && billDate < regDate) {
                    status = 'yellow';
                    reason = `Bill Date (${billDate}) is earlier than Patient Reg. Date (${regDate}) — verify match`;
                    candidates = [{ id: matchedPatient.id, uhid: matchedPatient.uhid, name: matchedPatient.name, mobile: matchedPatient.mobile, clinic_id: matchedPatient.clinic_id }];
                }
            }

            // Determine billing clinic_id
            const explicitBranchId = row.branchCode ? clinicByCode.get(String(row.branchCode).toUpperCase()) : undefined;
            const resolvedClinicId =
                explicitBranchId ||
                (branchMode === 'target_branch' ? defaultClinicId : matchedPatient?.clinic_id || defaultClinicId);

            // Duplicate import_hash check
            if (status === 'green' && matchedPatient) {
                const allAlreadyImported = validItems.every((it) => {
                    const h = this.computeBillingImportHash(resolvedClinicId, matchedPatient.id, billDate, it.category, it.payment_mode, Number(it.amount));
                    return existingDbHashes.has(h) || (process.env.LOCAL_IMPORT_SANDBOX === 'true' && this.importLocalStore.hasImportHash(h));
                });
                if (allAlreadyImported) {
                    status = 'red';
                    reason = 'Already imported (duplicate bill for patient, date, category & mode)';
                }
            }

            const enriched = {
                ...row,
                status,
                reason,
                candidates,
                matchedPatient: matchedPatient
                    ? {
                        id: matchedPatient.id,
                        uhid: matchedPatient.uhid,
                        name: matchedPatient.name,
                        clinic_id: matchedPatient.clinic_id,
                        branch_code: branchMap[matchedPatient.clinic_id]?.branch_code || null,
                    }
                    : null,
                resolvedClinicId,
                resolvedBranchCode: branchMap[resolvedClinicId]?.branch_code || 'CLINIC',
            };

            if (status === 'green') green.push(enriched);
            else if (status === 'yellow') yellow.push(enriched);
            else red.push(enriched);
        }

        return { green, yellow, red };
    }

    async importPreview(clinicId: string, dto: BillingImportPreviewDto) {
        const client = this.supabaseService.getClient();
        const { ids: orgIds, branchMap } = await this.utils.getOrgClinicScope(client);
        const targetIds = orgIds.length > 0 ? orgIds : [clinicId];
        const indexes = await this.loadAllOrgPatients(client, targetIds);
        const branchMode = dto.branchMode || 'patient_home_branch';
        const defaultClinicId = dto.targetClinicId || clinicId;
        const existingDbHashes = await this.loadExistingBillingHashes(client, targetIds);
        const result = this.classifyBillingRows(dto.rows || [], indexes, branchMode, defaultClinicId, branchMap, existingDbHashes);

        return {
            success: true,
            data: {
                summary: {
                    total: (dto.rows || []).length,
                    green: result.green.length,
                    yellow: result.yellow.length,
                    red: result.red.length,
                },
                green: result.green,
                yellow: result.yellow,
                red: result.red,
            },
        };
    }

    async importCommit(clinicId: string, dto: BillingImportCommitDto) {
        const client = this.supabaseService.getClient();
        const { ids: orgIds, branchMap, organizationId } = await this.utils.getOrgClinicScope(client);
        const targetIds = orgIds.length > 0 ? orgIds : [clinicId];
        const indexes = await this.loadAllOrgPatients(client, targetIds);
        const branchMode = dto.branchMode || 'patient_home_branch';
        const defaultClinicId = dto.targetClinicId || clinicId;
        const existingDbHashes = await this.loadExistingBillingHashes(client, targetIds);

        const classified = this.classifyBillingRows(dto.rows || [], indexes, branchMode, defaultClinicId, branchMap, existingDbHashes);
        const toCommit = classified.green;
        if (!toCommit.length) {
            return {
                success: true,
                data: { insertedBills: 0, createdOps: 0, skippedDuplicates: 0, unresolved: [...classified.yellow, ...classified.red] },
            };
        }

        // 1. Bulk-check & insert 1 Completed OP per (patient_id, bill_date)
        const opKeys = new Map<string, { patient_id: string; clinic_id: string; appointment_date: string; patient_name: string }>();
        for (const r of toCommit) {
            const billDate = String(r.appDate).slice(0, 10);
            const k = `${r.matchedPatient.id}|${billDate}`;
            if (!opKeys.has(k)) {
                opKeys.set(k, {
                    patient_id: r.matchedPatient.id,
                    clinic_id: r.resolvedClinicId,
                    appointment_date: billDate,
                    patient_name: r.matchedPatient.name,
                });
            }
        }
        const uniquePatientIds = Array.from(new Set(Array.from(opKeys.values()).map((v) => v.patient_id)));
        const existingOpSet = new Set<string>();
        for (let i = 0; i < uniquePatientIds.length; i += 200) {
            const slice = uniquePatientIds.slice(i, i + 200);
            const { data: existingOps } = await client
                .from('opdesk_sakhi_clinic_appointments')
                .select('patient_id, appointment_date')
                .in('patient_id', slice);
            for (const op of existingOps || []) {
                existingOpSet.add(`${op.patient_id}|${String(op.appointment_date).slice(0, 10)}`);
            }
        }
        const opsToInsert = Array.from(opKeys.entries())
            .filter(([k]) => !existingOpSet.has(k))
            .map(([, v]) => ({
                clinic_id: v.clinic_id,
                patient_id: v.patient_id,
                patient_name_snapshot: v.patient_name,
                appointment_date: v.appointment_date,
                start_time: '09:00',
                end_time: '09:15',
                type: 'OP Consultation',
                status: 'Completed',
                visit_reason: 'OP Visit',
                created_at: `${v.appointment_date}T09:00:00.000Z`,
            }));
        let createdOps = 0;
        for (let i = 0; i < opsToInsert.length; i += 250) {
            const chunk = opsToInsert.slice(i, i + 250);
            const { error: opErr } = await client.from('opdesk_sakhi_clinic_appointments').insert(chunk);
            if (!opErr) createdOps += chunk.length;
            else this.logger.warn(`OP bulk insert partial error: ${opErr.message}`);
        }

        // 2. Flatten line items & batch-allocate date-scoped INV-<BRANCH>-YYYYMMDD-XXXX
        const flatPending: Array<{
            payload: any;
            billDate: string;
            hash: string;
            wasYellowResolved: boolean;
            sourceRow: any;
        }> = [];
        const invoiceRequests: Array<{ clinicId: string; branchCode: string; billDate: string }> = [];
        let skippedDuplicates = 0;

        for (const r of toCommit) {
            const billDate = String(r.appDate).slice(0, 10);
            const validItems = (r.items || []).filter((it: any) => Number(it.amount || 0) > 0);
            for (const it of validItems) {
                const amt = Number(it.amount);
                const hash = this.computeBillingImportHash(r.resolvedClinicId, r.matchedPatient.id, billDate, it.category, it.payment_mode, amt);
                if (this.importLocalStore.hasImportHash(hash)) {
                    skippedDuplicates += 1;
                    continue;
                }
                const modeNorm = String(it.payment_mode || '').toLowerCase() === 'bank' ? 'bank_transfer' : String(it.payment_mode || '').toLowerCase();
                const remarksText = [r.companyName, r.remarks].filter(Boolean).join(' | ');
                invoiceRequests.push({ clinicId: r.resolvedClinicId, branchCode: r.resolvedBranchCode, billDate });
                flatPending.push({
                    billDate,
                    hash,
                    wasYellowResolved: Boolean(r.selectedPatientId || r.confirmedYellow),
                    sourceRow: r,
                    payload: {
                        clinic_id: r.resolvedClinicId,
                        patient_id: r.matchedPatient.id,
                        patient_name: r.matchedPatient.name,
                        service_name: remarksText ? `${it.category} - ${remarksText}` : it.category,
                        category: it.category,
                        quantity: 1,
                        unit_price: amt,
                        discount_pct: 0,
                        tax_pct: 0,
                        line_total: amt,
                        paid_amount: amt,
                        bill_date: billDate,
                        import_hash: hash,
                        status: BillingPaymentStatus.PAID,
                        payment_mode: modeNorm || 'cash',
                        notes: `[BILL_DATE:${billDate}]${remarksText ? ` ${remarksText}` : ''}`,
                        updated_at: new Date().toISOString(),
                    },
                });
            }
        }

        const invoices =
            process.env.LOCAL_IMPORT_SANDBOX === 'true'
                ? await this.importLocalStore.allocateDailyInvoices(invoiceRequests)
                : await Promise.all(
                    invoiceRequests.map(async (req) => {
                        const { data: inv, error: rpcErr } = await client.rpc('next_daily_invoice_seq', {
                            p_clinic_id: req.clinicId,
                            p_bill_date: req.billDate,
                        });
                        if (rpcErr || !inv) {
                            const fallback = await this.importLocalStore.allocateDailyInvoices([req]);
                            return fallback[0];
                        }
                        return inv as string;
                    }),
                );
        flatPending.forEach((item, idx) => {
            item.payload.invoice_number = invoices[idx];
        });

        let insertedBills = 0;
        const billDateEntries: Array<{ ledgerId: string; billDate: string }> = [];
        const hashEntries: Array<{ hash: string; ledgerId: string }> = [];
        const yellowLogs: any[] = [];
        const actor = TenantContext.getUserId() || 'org_admin';

        for (let i = 0; i < flatPending.length; i += 250) {
            const slice = flatPending.slice(i, i + 250);
            const { data: savedRows, error: insErr } = await client
                .from('billing_ledger')
                .insert(slice.map((s) => s.payload))
                .select('id');
            if (insErr) {
                this.logger.error(`billing_ledger bulk insert failed: ${insErr.message}`);
                continue;
            }
            for (let j = 0; j < (savedRows || []).length; j++) {
                const savedId = savedRows[j].id;
                const meta = slice[j];
                insertedBills += 1;
                billDateEntries.push({ ledgerId: savedId, billDate: meta.billDate });
                hashEntries.push({ hash: meta.hash, ledgerId: savedId });
                if (meta.wasYellowResolved) {
                    yellowLogs.push({
                        import_type: 'billing',
                        clinic_id: meta.payload.clinic_id,
                        organization_id: organizationId || undefined,
                        original_row: meta.sourceRow.rawRow || { patientId: meta.sourceRow.patientId, name: meta.sourceRow.name, appDate: meta.billDate },
                        flag_reason: meta.sourceRow.reason || 'Yellow row resolved',
                        resolution_action: meta.sourceRow.selectedPatientId ? 'picked_existing_patient' : 'confirmed_match',
                        resolved_patient_id: meta.payload.patient_id,
                        resolved_by: actor,
                    });
                }
            }
        }

        if (process.env.LOCAL_IMPORT_SANDBOX === 'true') {
            await Promise.all([
                this.importLocalStore.setBillDates(billDateEntries),
                this.importLocalStore.recordImportHashes(hashEntries),
                this.importLocalStore.appendYellowAuditLogs(yellowLogs),
            ]);
        } else if (yellowLogs.length > 0) {
            this.logger.log(`Billing import resolved ${yellowLogs.length} Yellow row(s) silently`);
        }

        return {
            success: true,
            data: {
                insertedBills,
                createdOps,
                skippedDuplicates,
                unresolved: [...classified.yellow, ...classified.red],
            },
        };
    }
}
