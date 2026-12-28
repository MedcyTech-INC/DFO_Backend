import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanDate, cleanNumber, cleanText, computeImportHash, isUuid, resolveClinicScope } from '../v2-excel.helper';

@Controller('api/v2/billing')
@UseGuards(V2AuthGuard)
export class V2BillingController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    private round2(val: number): number {
        return Math.round(Number(val || 0) * 100) / 100;
    }

    private normalizePaymentMode(raw: any): string {
        const key = String(raw || '')
            .trim()
            .toLowerCase()
            .replace(/[\s-]+/g, '_');
        if (['cash', 'upi', 'card', 'bank_transfer', 'insurance'].includes(key)) {
            return key;
        }
        return 'cash';
    }

    private computeEffectivePaid(row: any): number {
        if (row?.paid_amount !== null && row?.paid_amount !== undefined && row?.paid_amount !== '') {
            return Math.max(0, this.round2(Number(row.paid_amount)));
        }
        if (String(row?.status || '').toLowerCase() === 'paid') {
            return Math.max(0, this.round2(Number(row?.line_total || 0)));
        }
        return 0;
    }

    private deriveStatus(lineTotal: number, paidAmount: number): string {
        const total = this.round2(lineTotal);
        const paid = this.round2(paidAmount);
        if (paid >= total && total > 0) return 'paid';
        if (paid > 0) return 'partial';
        return 'unpaid';
    }

    private decorateBillRow(row: any, paymentCount = 0) {
        const lineTotal = this.round2(Number(row?.line_total || 0));
        const status = String(row?.status || 'unpaid').toLowerCase();
        const paidAmount = status === 'void' ? 0 : this.computeEffectivePaid(row);
        const balance = status === 'void' ? 0 : Math.max(0, this.round2(lineTotal - paidAmount));
        return {
            ...row,
            line_total: lineTotal,
            paid_amount: paidAmount,
            balance,
            status,
            payment_count: paymentCount,
        };
    }

    private isAdminUser(v2User: any): boolean {
        const role = String(v2User?.role || '').toLowerCase();
        return Boolean(v2User?.is_org_admin || v2User?.is_clinic_admin || role.includes('admin'));
    }

    private async loadPaymentCounts(supabase: any, clinicIds: string[], billIds: string[]): Promise<Map<string, number>> {
        const counts = new Map<string, number>();
        if (clinicIds.length === 0 || billIds.length === 0) return counts;

        const chunkSize = 200;
        for (let i = 0; i < billIds.length; i += chunkSize) {
            const chunk = billIds.slice(i, i + chunkSize);
            const { data, error } = await supabase
                .from('billing_payments')
                .select('billing_id')
                .in('clinic_id', clinicIds)
                .in('billing_id', chunk);

            if (error) break;
            for (const p of data || []) {
                if (!p.billing_id) continue;
                counts.set(p.billing_id, (counts.get(p.billing_id) || 0) + 1);
            }
        }
        return counts;
    }

    private async generateAtomicReceipt(supabase: any, clinicId: string, paidDate: string): Promise<string> {
        const { data, error } = await supabase.rpc('next_daily_receipt_seq', {
            p_clinic_id: clinicId,
            p_paid_date: paidDate,
        });
        if (error || !data) {
            return `RCP-${Date.now().toString().slice(-6)}`;
        }
        return String(data);
    }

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

        const rawRows = data || [];
        const billIds = rawRows.map((r: any) => r.id).filter((id: any) => isUuid(id));
        const paymentCounts = await this.loadPaymentCounts(supabase, clinicIds, billIds);
        const rows = rawRows.map((r: any) => this.decorateBillRow(r, paymentCounts.get(r.id) || 0));

        return { success: true, data: rows, total: rows.length };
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
        const lineTotal =
            body?.line_total !== undefined && body?.line_total !== ''
                ? this.round2(cleanNumber(body.line_total, 0))
                : this.computeLineTotal(qty, unitPrice, discountPct, taxPct);

        const requestedStatus = (cleanText(body?.status) || '').toLowerCase();
        const hasPaidInput = body?.paid_amount !== undefined && body?.paid_amount !== '' && body?.paid_amount !== null;
        let paidAmount = hasPaidInput ? Math.max(0, this.round2(cleanNumber(body.paid_amount, 0))) : 0;

        let status: string;
        if (requestedStatus === 'void') {
            status = 'void';
            paidAmount = 0;
        } else if (!hasPaidInput && requestedStatus === 'paid') {
            paidAmount = lineTotal;
            status = 'paid';
        } else {
            if (lineTotal > 0 && paidAmount > lineTotal) {
                throw new HttpException(
                    { success: false, error: `Paid amount cannot exceed bill total (₹${lineTotal.toFixed(2)}).` },
                    HttpStatus.BAD_REQUEST,
                );
            }
            status = this.deriveStatus(lineTotal, paidAmount);
        }

        const normalizedMode = cleanText(body?.payment_mode) ? this.normalizePaymentMode(body.payment_mode) : null;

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
            status,
            payment_mode: paidAmount > 0 ? normalizedMode || 'cash' : normalizedMode,
            notes: cleanText(body?.notes),
            updated_at: new Date().toISOString(),
        };

        const { data, error } = await supabase.from('billing_ledger').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        let paymentCount = 0;
        if (paidAmount > 0 && status !== 'void') {
            try {
                const receiptNumber = await this.generateAtomicReceipt(supabase, targetClinicId, billDate);
                const { error: payErr } = await supabase.from('billing_payments').insert({
                    clinic_id: targetClinicId,
                    billing_id: data.id,
                    receipt_number: receiptNumber,
                    entry_type: 'payment',
                    amount: paidAmount,
                    payment_mode: normalizedMode || 'cash',
                    paid_date: billDate,
                    paid_at: new Date().toISOString(),
                    collected_by: isUuid(req.v2User?.id) ? req.v2User.id : null,
                    source: 'manual',
                    notes: status === 'partial' ? 'Initial partial payment' : 'Full payment on bill creation',
                });
                if (!payErr) paymentCount = 1;
            } catch {
                // Keep bill creation resilient if receipt logging encounters a transient error
            }
        }

        return { success: true, data: this.decorateBillRow(data, paymentCount) };
    }

    @Get(':id/payments')
    async getPayments(@Req() req: any, @Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid bill id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const { data: bill, error: billErr } = await supabase
            .from('billing_ledger')
            .select('id, clinic_id, invoice_number, line_total, paid_amount, status')
            .in('clinic_id', clinicIds)
            .eq('id', id)
            .maybeSingle();

        if (billErr || !bill) {
            throw new HttpException({ success: false, error: 'Bill not found' }, HttpStatus.NOT_FOUND);
        }

        const { data: payments, error } = await supabase
            .from('billing_payments')
            .select('id, clinic_id, billing_id, receipt_number, entry_type, amount, payment_mode, reference_no, paid_date, paid_at, collected_by, source, notes, created_at')
            .eq('billing_id', id)
            .order('paid_date', { ascending: false })
            .order('created_at', { ascending: false });

        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const collectorIds = Array.from(new Set((payments || []).map((p: any) => p.collected_by).filter((cid: any) => isUuid(cid))));
        const collectorMap = new Map<string, string>();
        if (collectorIds.length > 0) {
            const { data: users } = await supabase
                .from('opdesk_sakhi_clinic_users')
                .select('id, first_name, last_name, email')
                .in('id', collectorIds);

            for (const u of users || []) {
                const name = [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || u.email || '';
                if (name) collectorMap.set(u.id, name);
            }
        }

        const enriched = (payments || []).map((p: any) => ({
            ...p,
            amount: this.round2(Number(p.amount || 0)),
            collected_by_name: p.collected_by ? collectorMap.get(p.collected_by) || null : null,
        }));

        return {
            success: true,
            data: enriched,
            bill: this.decorateBillRow(bill, enriched.length),
        };
    }

    @Post(':id/payments')
    async recordPayment(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid bill id' }, HttpStatus.BAD_REQUEST);
        const entryType = String(body?.entry_type || 'payment').trim().toLowerCase() === 'refund' ? 'refund' : 'payment';
        if (entryType === 'refund' && !this.isAdminUser(req.v2User)) {
            throw new HttpException(
                { success: false, error: 'Forbidden: Only Admin or Org Admin can issue refunds.' },
                HttpStatus.FORBIDDEN,
            );
        }

        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const { data: existing, error: fetchErr } = await supabase
            .from('billing_ledger')
            .select('*')
            .in('clinic_id', clinicIds)
            .eq('id', id)
            .maybeSingle();

        if (fetchErr || !existing) {
            throw new HttpException({ success: false, error: 'Invoice row not found' }, HttpStatus.NOT_FOUND);
        }

        if (String(existing.status || '').toLowerCase() === 'void') {
            throw new HttpException(
                { success: false, error: 'Cannot record payments or refunds on a voided bill.' },
                HttpStatus.BAD_REQUEST,
            );
        }

        const amount = this.round2(cleanNumber(body?.amount, 0));
        if (!Number.isFinite(amount) || amount <= 0) {
            throw new HttpException({ success: false, error: 'Amount must be greater than 0.' }, HttpStatus.BAD_REQUEST);
        }

        const total = this.round2(Number(existing.line_total || 0));
        const currentPaid = this.computeEffectivePaid(existing);
        let newPaid = currentPaid;

        if (entryType === 'payment') {
            const remaining = Math.max(0, this.round2(total - currentPaid));
            if (remaining <= 0) {
                throw new HttpException({ success: false, error: 'This bill is already fully paid.' }, HttpStatus.BAD_REQUEST);
            }
            if (amount > remaining + 0.001) {
                throw new HttpException(
                    { success: false, error: `Amount exceeds remaining balance due (₹${remaining.toFixed(2)}).` },
                    HttpStatus.BAD_REQUEST,
                );
            }
            newPaid = Math.min(total, this.round2(currentPaid + amount));
        } else {
            if (currentPaid <= 0) {
                throw new HttpException({ success: false, error: 'No paid amount is available to refund.' }, HttpStatus.BAD_REQUEST);
            }
            if (amount > currentPaid + 0.001) {
                throw new HttpException(
                    { success: false, error: `Refund amount cannot exceed paid amount (₹${currentPaid.toFixed(2)}).` },
                    HttpStatus.BAD_REQUEST,
                );
            }
            newPaid = Math.max(0, this.round2(currentPaid - amount));
        }

        const nextStatus = this.deriveStatus(total, newPaid);
        const mode = this.normalizePaymentMode(body?.payment_mode || body?.mode || existing.payment_mode);
        const paidDate = cleanDate(body?.paid_date) || new Date().toISOString().slice(0, 10);

        let updateQuery = supabase
            .from('billing_ledger')
            .update({
                paid_amount: newPaid,
                status: nextStatus,
                ...(entryType === 'payment' ? { payment_mode: mode } : {}),
                updated_at: new Date().toISOString(),
            })
            .eq('id', id);

        if (existing.paid_amount === null || existing.paid_amount === undefined) {
            updateQuery = updateQuery.is('paid_amount', null);
        } else {
            updateQuery = updateQuery.eq('paid_amount', existing.paid_amount);
        }

        const { data: updatedLedger, error: updateErr } = await updateQuery.select().maybeSingle();
        if (updateErr) throw new HttpException({ success: false, error: updateErr.message }, HttpStatus.BAD_REQUEST);
        if (!updatedLedger) {
            throw new HttpException(
                { success: false, error: 'Payment conflict detected. Please refresh and try again.' },
                HttpStatus.CONFLICT,
            );
        }

        const receiptNumber = await this.generateAtomicReceipt(supabase, existing.clinic_id, paidDate);
        const { data: savedPayment, error: payErr } = await supabase
            .from('billing_payments')
            .insert({
                clinic_id: existing.clinic_id,
                billing_id: existing.id,
                receipt_number: receiptNumber,
                entry_type: entryType,
                amount,
                payment_mode: mode,
                reference_no: cleanText(body?.reference_no),
                paid_date: paidDate,
                paid_at: new Date().toISOString(),
                collected_by: isUuid(req.v2User?.id) ? req.v2User.id : null,
                source: 'manual',
                notes: cleanText(body?.notes),
            })
            .select()
            .single();

        if (payErr) {
            await supabase
                .from('billing_ledger')
                .update({
                    paid_amount: existing.paid_amount ?? 0,
                    status: existing.status,
                    payment_mode: existing.payment_mode ?? null,
                    updated_at: new Date().toISOString(),
                })
                .eq('id', existing.id);
            throw new HttpException({ success: false, error: `Failed to save payment receipt: ${payErr.message}` }, HttpStatus.BAD_REQUEST);
        }

        const paymentCounts = await this.loadPaymentCounts(supabase, [existing.clinic_id], [existing.id]);
        return {
            success: true,
            payment: {
                ...savedPayment,
                amount: this.round2(Number(savedPayment.amount || 0)),
                collected_by_name: req.v2User?.name || req.v2User?.email || null,
            },
            data: this.decorateBillRow(updatedLedger, paymentCounts.get(existing.id) || 0),
        };
    }

    @Patch(':id')
    async update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid bill id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);

        const { data: existing, error: fetchErr } = await supabase
            .from('billing_ledger')
            .select('*')
            .in('clinic_id', clinicIds)
            .eq('id', id)
            .maybeSingle();

        if (fetchErr || !existing) {
            throw new HttpException({ success: false, error: 'Bill not found' }, HttpStatus.NOT_FOUND);
        }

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
        if (body.payment_mode !== undefined) {
            patch.payment_mode = cleanText(body.payment_mode) ? this.normalizePaymentMode(body.payment_mode) : null;
        }
        if (body.notes !== undefined) patch.notes = cleanText(body.notes);

        const pricingChanged =
            body.quantity !== undefined ||
            body.unit_price !== undefined ||
            body.discount_pct !== undefined ||
            body.tax_pct !== undefined;

        let nextLineTotal = this.round2(Number(existing.line_total || 0));
        if (body.line_total !== undefined) {
            nextLineTotal = this.round2(Math.max(0, cleanNumber(body.line_total, 0)));
            patch.line_total = nextLineTotal;
        } else if (pricingChanged) {
            nextLineTotal = this.computeLineTotal(
                patch.quantity ?? Math.max(1, Number(existing.quantity || 1)),
                patch.unit_price ?? Math.max(0, Number(existing.unit_price || 0)),
                patch.discount_pct ?? Math.max(0, Number(existing.discount_pct || 0)),
                patch.tax_pct ?? Math.max(0, Number(existing.tax_pct || 0)),
            );
            patch.line_total = nextLineTotal;
        }

        let nextPaid = this.computeEffectivePaid(existing);
        let nextStatus = String(existing.status || 'unpaid').toLowerCase();

        if (body.status !== undefined && body.paid_amount === undefined) {
            const reqStatus = (cleanText(body.status) || 'unpaid').toLowerCase();
            nextStatus = reqStatus;
            patch.status = reqStatus;
            if (reqStatus === 'paid') {
                nextPaid = nextLineTotal;
                patch.paid_amount = nextPaid;
            } else if (reqStatus === 'unpaid' || reqStatus === 'void') {
                nextPaid = 0;
                patch.paid_amount = 0;
            }
        } else if (body.paid_amount !== undefined) {
            nextPaid = Math.max(0, this.round2(cleanNumber(body.paid_amount, 0)));
            if (nextLineTotal > 0 && nextPaid > nextLineTotal) {
                throw new HttpException(
                    { success: false, error: `Paid amount cannot exceed bill total (₹${nextLineTotal.toFixed(2)}).` },
                    HttpStatus.BAD_REQUEST,
                );
            }
            patch.paid_amount = nextPaid;
            if (body.status !== undefined) {
                patch.status = (cleanText(body.status) || 'unpaid').toLowerCase();
            } else if (nextStatus !== 'void') {
                patch.status = this.deriveStatus(nextLineTotal, nextPaid);
            }
        } else if ((pricingChanged || body.line_total !== undefined) && nextStatus !== 'void') {
            patch.status = this.deriveStatus(nextLineTotal, nextPaid);
        }

        const { data, error } = await supabase.from('billing_ledger').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const paymentCounts = await this.loadPaymentCounts(supabase, [existing.clinic_id], [id]);
        return { success: true, data: this.decorateBillRow(data, paymentCounts.get(id) || 0) };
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
