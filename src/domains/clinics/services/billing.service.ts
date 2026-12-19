import { Injectable, Logger } from '@nestjs/common';
import { ClinicsSupabaseService } from './clinics-supabase.service';
import {
    BatchUpsertBillingDto,
    BillingChatCommandDto,
    BillingLedgerRowDto,
    BillingPaymentMode,
    BillingPaymentStatus,
    RecordBillingPaymentDto,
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

    constructor(private readonly supabaseService: ClinicsSupabaseService) { }

    private computeLineTotal(row: BillingLedgerRowDto): number {
        const qty = Number(row.quantity || 0);
        const price = Number(row.unit_price || 0);
        const discount = Number(row.discount_pct || 0);
        const tax = Number(row.tax_pct || 0);
        const discounted = qty * price * (1 - discount / 100);
        return Math.round(discounted * (1 + tax / 100) * 100) / 100;
    }

    async getLedger(clinicId: string, filters: { status?: string; search?: string }) {
        const client = this.supabaseService.getClient();
        let query = client
            .from('opdesk_billing_dump')
            .select('*')
            .order('app_date', { ascending: false, nullsFirst: false })
            .limit(1000);

        const { data, error } = await query;
        if (error) {
            this.logger.warn(`getLedger query failed: ${error.message}`);
            return { success: false, data: [], error: error.message };
        }
        const normalized = (data || []).map((r: any) => ({
            id: r.id,
            invoice_number: r.invoice_number || r.bill_id || r.invoice_no || String(r.id || '').slice(0, 8),
            patient_id: r.patient_id || null,
            patient_name: r.patient_name || r.patient || r.name || 'Patient',
            service_name: r.service_name || r.service || r.item || r.treatment || r.description || 'OP Billing',
            category: r.billing_category || r.category || r.department || 'General',
            quantity: Number(r.quantity || 1),
            unit_price: Number(r.unit_price || r.price || r.amount || r.total || 0),
            discount_pct: Number(r.discount_pct || r.discount || 0),
            tax_pct: Number(r.tax_pct || r.tax || 0),
            line_total: Number(r.line_total || r.total_amount || r.total || r.amount || 0),
            paid_amount: Number(r.paid_amount || r.paid || 0),
            status: (String(r.status || r.payment_status || 'paid').toLowerCase() as any),
            payment_mode: (String(r.payment_mode || r.mode || '').toLowerCase() as any) || '',
            bill_date: r.app_date || r.bill_date || r.billing_date || r.invoice_date || r.visit_date || r.date || r.created_at || r.ingested_at || null,
            notes: r.notes || '',
        }));
        return { success: true, data: normalized };
    }

    async batchUpsert(clinicId: string, dto: BatchUpsertBillingDto) {
        const client = this.supabaseService.getClient();

        if (dto.deleted_ids?.length) {
            const { error: delError } = await client
                .from('opdesk_billing_dump')
                .delete()
                .in('id', dto.deleted_ids);
            if (delError) {
                return { success: false, error: delError.message };
            }
        }

        if (!dto.rows?.length) {
            return { success: true, data: [] };
        }

        const payload = dto.rows.map((row) => {
            const lineTotal = this.computeLineTotal(row);
            const paidAmount = row.status === BillingPaymentStatus.PAID ? lineTotal : Number(row.paid_amount || 0);
            return {
                ...(row.id ? { id: row.id } : {}),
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
            .from('opdesk_billing_dump')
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
        const { data: existing, error: fetchError } = await client
            .from('opdesk_billing_dump')
            .select('*')
            .eq('id', dto.invoice_id)
            .single();

        if (fetchError || !existing) {
            return { success: false, error: fetchError?.message || 'Invoice row not found' };
        }

        const newPaid = Number(existing.paid_amount || 0) + Number(dto.amount);
        const total = Number(existing.line_total || 0);
        const status =
            newPaid >= total ? BillingPaymentStatus.PAID : newPaid > 0 ? BillingPaymentStatus.PARTIAL : BillingPaymentStatus.UNPAID;

        const { data, error } = await client
            .from('opdesk_billing_dump')
            .update({
                paid_amount: newPaid,
                status,
                payment_mode: dto.mode,
                updated_at: new Date().toISOString(),
            })
            .eq('id', dto.invoice_id)
            .select()
            .single();

        if (error) {
            return { success: false, error: error.message };
        }
        return { success: true, data };
    }

    async getCatalog(_clinicId: string, search?: string) {
        if (!search) return { success: true, data: DEFAULT_CATALOG };
        const q = search.toLowerCase();
        return {
            success: true,
            data: DEFAULT_CATALOG.filter((item) => item.name.toLowerCase().includes(q) || item.category.toLowerCase().includes(q)),
        };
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
        const discountPct = discountMatch ? Number(discountMatch[1]) : 0;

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
