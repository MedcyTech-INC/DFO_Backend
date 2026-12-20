import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ClinicsSupabaseService } from './clinics-supabase.service';
import { ClinicsUtilsService } from './clinics-utils.service';
import { TenantContext } from '../../../infrastructure/context/tenant.context';
import {
    BatchUpsertBillingDto,
    BillingChatCommandDto,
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
    ) {}

    private computeLineTotal(row: BillingLedgerRowDto): number {
        const qty = Number(row.quantity || 0);
        const price = Number(row.unit_price || 0);
        const discount = Math.min(15, Math.max(0, Number(row.discount_pct || 0)));
        const tax = Number(row.tax_pct || 0);
        const discounted = qty * price * (1 - discount / 100);
        return Math.round(discounted * (1 + tax / 100) * 100) / 100;
    }

    async getLedger(clinicId: string, filters: { status?: string; search?: string; scope?: string }) {
        const client = this.supabaseService.getClient();
        const { ids: orgIds, branchMap, organizationId } = await this.utils.getOrgClinicScope(client);
        const targetIds =
            filters.scope === 'org' && TenantContext.isOrgAdmin() && orgIds.length > 0
                ? orgIds
                : [clinicId];

        let liveQuery = client
            .from('billing_ledger')
            .select('*')
            .in('clinic_id', targetIds)
            .order('created_at', { ascending: false })
            .limit(1000);

        if (filters.status && filters.status !== 'all') {
            liveQuery = liveQuery.eq('status', filters.status);
        }
        if (filters.search) {
            const safeSearch = filters.search.trim().replace(/[,\.()"]/g, '');
            if (safeSearch) {
                liveQuery = liveQuery.or(
                    `patient_name.ilike.%${safeSearch}%,service_name.ilike.%${safeSearch}%,invoice_number.ilike.%${safeSearch}%`,
                );
            }
        }

        const dumpQuery = organizationId
            ? client
                  .from('opdesk_billing_dump')
                  .select('*')
                  .eq('organization_id', organizationId)
                  .order('app_date', { ascending: false, nullsFirst: false })
                  .limit(1000)
            : Promise.resolve({ data: [], error: null });

        const [liveRes, dumpRes] = await Promise.all([liveQuery, dumpQuery]);
        if (liveRes.error) {
            this.logger.warn(`getLedger query failed: ${liveRes.error.message}`);
        }
        if (dumpRes.error) {
            this.logger.warn(`opdesk_billing_dump query failed: ${dumpRes.error.message}`);
        }

        const liveRows = (liveRes.data || []).map((r: any) => ({
            ...r,
            bill_date: r.created_at || r.updated_at || null,
            branch_code: branchMap[r.clinic_id]?.branch_code || null,
            branch_name: branchMap[r.clinic_id]?.name || null,
        }));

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
                bill_date: r.app_date || r.bill_date || r.billing_date || r.invoice_date || r.visit_date || r.date || r.created_at || r.ingested_at || null,
                notes: r.row_remark || 'Imported Sparta Billing',
            }))
            .filter((row: any) => {
                if (filters.status && filters.status !== 'all' && row.status !== filters.status) return false;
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

        return { success: true, data: [...liveRows, ...dumpRows] };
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

        const payload = dto.rows.map((row) => {
            const lineTotal = this.computeLineTotal(row);
            const paidAmount = row.status === BillingPaymentStatus.PAID ? lineTotal : Number(row.paid_amount || 0);
            return {
                ...(row.id ? { id: row.id } : {}),
                clinic_id: clinicId,
                invoice_number: row.invoice_number || `INV-${Date.now().toString().slice(-6)}`,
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
                status: row.status || (paidAmount >= lineTotal && lineTotal > 0 ? BillingPaymentStatus.PAID : BillingPaymentStatus.UNPAID),
                payment_mode: row.payment_mode || null,
                notes: row.notes || null,
                updated_at: new Date().toISOString(),
            };
        });

        const { data, error } = await client
            .from('billing_ledger')
            .upsert(payload, { onConflict: 'id' })
            .select();

        if (error) {
            this.logger.error(`batchUpsert failed: ${error.message}`);
            return { success: false, error: error.message };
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
}
