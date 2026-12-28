import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanDate, cleanNumber, cleanText, computeImportHash, isUuid, resolveClinicScope } from '../v2-excel.helper';

@Controller('api/v2/billing')
@UseGuards(V2AuthGuard)
export class V2BillingController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    @Get()
    async list(@Req() req: any, @Query('limit') limitStr = '500', @Query('search') search?: string) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, data: [], total: 0 };

        const limit = Math.min(2000, Math.max(1, Number(limitStr) || 500));
        let query = supabase
            .from('billing_ledger')
            .select('id, clinic_id, bill_date, invoice_number, patient_id, patient_name, service_name, category, quantity, unit_price, discount_pct, tax_pct, line_total, paid_amount, status, payment_mode, notes, import_hash, created_at')
            .in('clinic_id', clinicIds)
            .order('bill_date', { ascending: false })
            .order('created_at', { ascending: false })
            .limit(limit);

        if (search?.trim()) {
            const s = search.trim();
            query = query.or(`patient_name.ilike.%${s}%,service_name.ilike.%${s}%,invoice_number.ilike.%${s}%`);
        }

        const { data, error } = await query;
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data: data || [], total: (data || []).length };
    }

    private async generateAtomicInvoice(supabase: any, clinicId: string, billDate: string): Promise<string> {
        const { data, error } = await supabase.rpc('next_daily_invoice_seq', {
            p_clinic_id: clinicId,
            p_bill_date: billDate,
        });
        if (error || !data) {
            return `INV-${Date.now().toString().slice(-6)}`;
        }
        return String(data);
    }

    private computeLineTotal(qty: number, unitPrice: number, discountPct: number, taxPct: number): number {
        const base = qty * unitPrice * (1 - discountPct / 100);
        return Math.round(base * (1 + taxPct / 100) * 100) / 100;
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const supabase = this.supabaseService.getClient();
        const { clinicId } = await resolveClinicScope(supabase, req.v2User);
        const targetClinicId = isUuid(body?.clinic_id) ? body.clinic_id : clinicId;
        if (!targetClinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const billDate = cleanDate(body?.bill_date) || new Date().toISOString().slice(0, 10);
        const invoiceNumber = cleanText(body?.invoice_number) || (await this.generateAtomicInvoice(supabase, targetClinicId, billDate));
        const qty = Math.max(1, cleanNumber(body?.quantity, 1));
        const unitPrice = Math.max(0, cleanNumber(body?.unit_price, 0));
        const discountPct = Math.min(100, Math.max(0, cleanNumber(body?.discount_pct, 0)));
        const taxPct = Math.max(0, cleanNumber(body?.tax_pct, 0));
        const lineTotal = body?.line_total !== undefined && body?.line_total !== '' ? cleanNumber(body.line_total, 0) : this.computeLineTotal(qty, unitPrice, discountPct, taxPct);
        const paidAmount = Math.max(0, cleanNumber(body?.paid_amount, 0));

        const payload = {
            clinic_id: targetClinicId,
            bill_date: billDate,
            invoice_number: invoiceNumber,
            patient_id: isUuid(body?.patient_id) ? body.patient_id : null,
            patient_name: cleanText(body?.patient_name) || 'Walk-in Patient',
            service_name: cleanText(body?.service_name) || 'Consultation',
            category: cleanText(body?.category) || 'General',
            quantity: qty,
            unit_price: unitPrice,
            discount_pct: discountPct,
            tax_pct: taxPct,
            line_total: lineTotal,
            paid_amount: paidAmount,
            status: cleanText(body?.status) || (paidAmount >= lineTotal && lineTotal > 0 ? 'paid' : paidAmount > 0 ? 'partial' : 'unpaid'),
            payment_mode: cleanText(body?.payment_mode),
            notes: cleanText(body?.notes),
            updated_at: new Date().toISOString(),
        };

        const { data, error } = await supabase.from('billing_ledger').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Patch(':id')
    async update(@Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid bill id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const patch: Record<string, any> = { updated_at: new Date().toISOString() };

        if (body.bill_date !== undefined) patch.bill_date = cleanDate(body.bill_date);
        if (body.invoice_number !== undefined) patch.invoice_number = cleanText(body.invoice_number);
        if (body.patient_name !== undefined) patch.patient_name = cleanText(body.patient_name);
        if (body.service_name !== undefined) patch.service_name = cleanText(body.service_name);
        if (body.category !== undefined) patch.category = cleanText(body.category);
        if (body.quantity !== undefined) patch.quantity = Math.max(1, cleanNumber(body.quantity, 1));
        if (body.unit_price !== undefined) patch.unit_price = Math.max(0, cleanNumber(body.unit_price, 0));
        if (body.discount_pct !== undefined) patch.discount_pct = Math.min(100, Math.max(0, cleanNumber(body.discount_pct, 0)));
        if (body.tax_pct !== undefined) patch.tax_pct = Math.max(0, cleanNumber(body.tax_pct, 0));
        if (body.line_total !== undefined) patch.line_total = cleanNumber(body.line_total, 0);
        if (body.paid_amount !== undefined) patch.paid_amount = Math.max(0, cleanNumber(body.paid_amount, 0));
        if (body.status !== undefined) patch.status = cleanText(body.status);
        if (body.payment_mode !== undefined) patch.payment_mode = cleanText(body.payment_mode);
        if (body.notes !== undefined) patch.notes = cleanText(body.notes);

        const { data, error } = await supabase.from('billing_ledger').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Delete(':id')
    async remove(@Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid bill id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { error } = await supabase.from('billing_ledger').delete().eq('id', id);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true };
    }

    @Post('import')
    async importRows(@Req() req: any, @Body() body: { rows: any[]; overwrite?: boolean }) {
        const supabase = this.supabaseService.getClient();
        const { clinicId } = await resolveClinicScope(supabase, req.v2User);
        if (!clinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const overwrite = Boolean(body?.overwrite);
        let inserted = 0;
        let updated = 0;
        let skipped = 0;
        const errors: Array<{ row: number; error: string }> = [];

        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            try {
                const patientName = cleanText(r?.patient_name);
                const serviceName = cleanText(r?.service_name);
                if (!patientName || !serviceName) {
                    skipped++;
                    continue;
                }

                const targetClinicId = isUuid(r?.clinic_id) ? r.clinic_id : clinicId;
                const billDate = cleanDate(r?.bill_date) || new Date().toISOString().slice(0, 10);
                const qty = Math.max(1, cleanNumber(r?.quantity, 1));
                const unitPrice = Math.max(0, cleanNumber(r?.unit_price, 0));
                const discountPct = Math.min(100, Math.max(0, cleanNumber(r?.discount_pct, 0)));
                const taxPct = Math.max(0, cleanNumber(r?.tax_pct, 0));
                const lineTotal = r?.line_total !== undefined && r?.line_total !== '' ? cleanNumber(r.line_total, 0) : this.computeLineTotal(qty, unitPrice, discountPct, taxPct);
                const paidAmount = Math.max(0, cleanNumber(r?.paid_amount, 0));

                const importHash = computeImportHash('v2_bill', [
                    targetClinicId,
                    billDate,
                    cleanText(r?.invoice_number),
                    patientName,
                    serviceName,
                    lineTotal,
                ]);

                let existingId: string | null = isUuid(r?.id) ? r.id : null;
                if (!existingId) {
                    const { data: found } = await supabase
                        .from('billing_ledger')
                        .select('id')
                        .eq('import_hash', importHash)
                        .maybeSingle();
                    existingId = found?.id || null;
                }

                const payload: Record<string, any> = {
                    clinic_id: targetClinicId,
                    bill_date: billDate,
                    patient_name: patientName,
                    service_name: serviceName,
                    category: cleanText(r?.category) || 'General',
                    quantity: qty,
                    unit_price: unitPrice,
                    discount_pct: discountPct,
                    tax_pct: taxPct,
                    line_total: lineTotal,
                    paid_amount: paidAmount,
                    status: cleanText(r?.status) || (paidAmount >= lineTotal && lineTotal > 0 ? 'paid' : paidAmount > 0 ? 'partial' : 'unpaid'),
                    payment_mode: cleanText(r?.payment_mode),
                    notes: cleanText(r?.notes),
                    import_hash: importHash,
                    updated_at: new Date().toISOString(),
                };

                if (existingId) {
                    if (overwrite) {
                        if (cleanText(r?.invoice_number)) payload.invoice_number = cleanText(r.invoice_number);
                        const { error } = await supabase.from('billing_ledger').update(payload).eq('id', existingId);
                        if (error) throw error;
                        updated++;
                    } else {
                        skipped++;
                    }
                } else {
                    payload.invoice_number = cleanText(r?.invoice_number) || (await this.generateAtomicInvoice(supabase, targetClinicId, billDate));
                    const { error } = await supabase.from('billing_ledger').insert([payload]);
                    if (error) throw error;
                    inserted++;
                }
            } catch (err: any) {
                errors.push({ row: i + 1, error: err?.message || 'Import error' });
            }
        }

        return { success: true, inserted, updated, skipped, errors };
    }
}
