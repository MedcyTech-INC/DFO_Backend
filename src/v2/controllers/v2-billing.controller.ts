import { Body, Controller, Delete, Get, HttpException, HttpStatus, Logger, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanDate, cleanNumber, cleanText, computeImportHash, isUuid, parsePagination, resolveClinicScope } from '../v2-excel.helper';

@Controller('api/v2/billing')
@UseGuards(V2AuthGuard)
export class V2BillingController {
    private readonly logger = new Logger(V2BillingController.name);

    constructor(private readonly supabaseService: V2SupabaseService) {}

    private round2(val: number): number {
        return Math.round(Number(val || 0) * 100) / 100;
    }

    private todayIst(): string {
        return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Kolkata',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).format(new Date());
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

    private validatePaymentModeStrict(raw: any): string {
        const key = String(raw || '')
            .trim()
            .toLowerCase()
            .replace(/[\s-]+/g, '_');
        if (['cash', 'upi', 'card', 'bank_transfer', 'insurance'].includes(key)) {
            return key;
        }
        throw new HttpException(
            { success: false, error: 'Please choose a valid payment mode: Cash, UPI, Card, Bank Transfer, or Insurance.' },
            HttpStatus.BAD_REQUEST,
        );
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

    private decorateBillRow(
        row: any,
        meta?: {
            count: number;
            collected: number;
            refunded: number;
            lastPaidDate: string | null;
            modes: string[];
        },
    ) {
        const lineTotal = this.round2(Number(row?.line_total || 0));
        const status = String(row?.status || 'unpaid').toLowerCase();
        const paidAmount = this.computeEffectivePaid(row);
        const balance = status === 'void' ? 0 : Math.max(0, this.round2(lineTotal - paidAmount));
        const refundPending = status === 'void' && paidAmount > 0 ? paidAmount : 0;
        return {
            ...row,
            line_total: lineTotal,
            paid_amount: paidAmount,
            balance,
            refund_pending: refundPending,
            status,
            payment_count: meta?.count ?? 0,
            collected_total: meta ? this.round2(meta.collected) : paidAmount,
            refunded_total: meta ? this.round2(meta.refunded) : 0,
            last_paid_date: meta?.lastPaidDate ?? null,
            payment_modes: meta?.modes ?? [],
        };
    }

    private isAdminUser(v2User: any): boolean {
        const role = String(v2User?.role || '').toLowerCase();
        return Boolean(v2User?.is_org_admin || v2User?.is_clinic_admin || role.includes('admin'));
    }

    private sanitizeSearch(raw?: string): string {
        return String(raw || '')
            .trim()
            .replace(/[(),%]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    private async loadPaymentMeta(
        supabase: any,
        clinicIds: string[],
        billIds: string[],
    ): Promise<Map<string, { count: number; collected: number; refunded: number; lastPaidDate: string | null; modes: string[] }>> {
        const map = new Map<string, { count: number; collected: number; refunded: number; lastPaidDate: string | null; modes: string[] }>();
        if (clinicIds.length === 0 || billIds.length === 0) return map;

        const chunkSize = 100;
        for (let i = 0; i < billIds.length; i += chunkSize) {
            const chunk = billIds.slice(i, i + chunkSize);
            const { data, error } = await supabase
                .from('billing_payments')
                .select('billing_id, entry_type, amount, paid_date, payment_mode')
                .in('clinic_id', clinicIds)
                .in('billing_id', chunk);

            if (error) {
                this.logger.warn(`loadPaymentMeta failed (${error.code || 'ERR'}): ${error.message}`);
                break;
            }
            for (const p of data || []) {
                if (!p.billing_id) continue;
                const entry = map.get(p.billing_id) || {
                    count: 0,
                    collected: 0,
                    refunded: 0,
                    lastPaidDate: null,
                    modes: [],
                };
                entry.count += 1;
                const amt = this.round2(Number(p.amount || 0));
                if (String(p.entry_type || '').toLowerCase() === 'refund') {
                    entry.refunded = this.round2(entry.refunded + amt);
                } else {
                    entry.collected = this.round2(entry.collected + amt);
                    const mode = String(p.payment_mode || '').trim().toLowerCase();
                    if (mode && !entry.modes.includes(mode)) entry.modes.push(mode);
                }
                const pd = p.paid_date ? String(p.paid_date).slice(0, 10) : null;
                if (pd && (!entry.lastPaidDate || pd > entry.lastPaidDate)) {
                    entry.lastPaidDate = pd;
                }
                map.set(p.billing_id, entry);
            }
        }
        return map;
    }

    private async loadBillingSummary(
        supabase: any,
        clinicIds: string[],
    ): Promise<{ totalBilled: number; totalCollected: number; pendingDue: number; pendingCount: number }> {
        if (clinicIds.length === 0) {
            return { totalBilled: 0, totalCollected: 0, pendingDue: 0, pendingCount: 0 };
        }
        const batchSize = 1000;
        let offset = 0;
        let totalBilled = 0;
        let totalCollected = 0;
        let pendingDue = 0;
        let pendingCount = 0;

        while (true) {
            const { data, error } = await supabase
                .from('billing_ledger')
                .select('line_total, paid_amount, status')
                .in('clinic_id', clinicIds)
                .range(offset, offset + batchSize - 1);

            if (error) {
                this.logger.error(`loadBillingSummary failed (${error.code || 'ERR'}): ${error.message}`);
                throw new HttpException({ success: false, error: 'Could not calculate billing totals.' }, HttpStatus.BAD_REQUEST);
            }

            const batch = data || [];
            for (const row of batch) {
                const st = String(row?.status || '').toLowerCase();
                if (st === 'void') continue;
                const total = this.round2(Number(row?.line_total || 0));
                const paid = this.computeEffectivePaid(row);
                const bal = Math.max(0, this.round2(total - paid));
                totalBilled = this.round2(totalBilled + total);
                totalCollected = this.round2(totalCollected + paid);
                if (bal > 0) {
                    pendingDue = this.round2(pendingDue + bal);
                    pendingCount += 1;
                }
            }

            if (batch.length < batchSize) break;
            offset += batchSize;
        }

        return { totalBilled, totalCollected, pendingDue, pendingCount };
    }

    private async sumReceiptsNet(supabase: any, clinicIds: string[], billingId: string): Promise<number> {
        const { data, error } = await supabase
            .from('billing_payments')
            .select('entry_type, amount')
            .in('clinic_id', clinicIds)
            .eq('billing_id', billingId);

        if (error) {
            throw new HttpException({ success: false, error: 'Could not read existing payment receipts.' }, HttpStatus.BAD_REQUEST);
        }

        let net = 0;
        for (const p of data || []) {
            const amt = this.round2(Number(p.amount || 0));
            net = this.round2(net + (String(p.entry_type || '').toLowerCase() === 'refund' ? -amt : amt));
        }
        return Math.max(0, net);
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
    async list(
        @Req() req: any,
        @Query('page') pageStr = '1',
        @Query('limit') limitStr = '100',
        @Query('search') search?: string,
        @Query('status') statusParam?: string,
    ) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) {
            return {
                success: true,
                data: [],
                total: 0,
                page: 1,
                limit: 100,
                totalPages: 1,
                summary: { totalBilled: 0, totalCollected: 0, pendingDue: 0, pendingCount: 0 },
            };
        }

        const { page, limit, from, to } = parsePagination(pageStr, limitStr, 100);
        const normalizedStatus = String(statusParam || '').trim().toLowerCase();
        const isPendingFilter = normalizedStatus === 'pending';

        let query = supabase
            .from('billing_ledger')
            .select('id, clinic_id, bill_date, invoice_number, patient_id, patient_name, service_name, category, quantity, unit_price, discount_pct, tax_pct, line_total, paid_amount, status, payment_mode, notes, import_hash, created_at', { count: 'exact' })
            .in('clinic_id', clinicIds);

        if (isPendingFilter) {
            query = query
                .in('status', ['unpaid', 'partial'])
                .order('bill_date', { ascending: true })
                .order('created_at', { ascending: true });
        } else {
            if (['unpaid', 'partial', 'paid', 'void'].includes(normalizedStatus)) {
                query = query.eq('status', normalizedStatus);
            }
            query = query
                .order('bill_date', { ascending: false })
                .order('created_at', { ascending: false });
        }

        const safeSearch = this.sanitizeSearch(search);
        if (safeSearch) {
            query = query.or(`patient_name.ilike.%${safeSearch}%,service_name.ilike.%${safeSearch}%,invoice_number.ilike.%${safeSearch}%`);
        }

        const [listRes, summary] = await Promise.all([
            query.range(from, to),
            this.loadBillingSummary(supabase, clinicIds),
        ]);

        if (listRes.error) throw new HttpException({ success: false, error: listRes.error.message }, HttpStatus.BAD_REQUEST);

        const rawRows = listRes.data || [];
        const billIds = rawRows.map((r: any) => r.id).filter((id: any) => isUuid(id));
        const paymentMeta = await this.loadPaymentMeta(supabase, clinicIds, billIds);
        const rows = rawRows.map((r: any) => this.decorateBillRow(r, paymentMeta.get(r.id)));
        const total = listRes.count ?? rows.length;

        return {
            success: true,
            data: rows,
            total,
            page,
            limit,
            totalPages: Math.max(1, Math.ceil(total / limit)),
            summary,
        };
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

    private validateNumericField(raw: any, label: string, min: number, max?: number, fallback = 0): number {
        if (raw === undefined || raw === null || raw === '') return fallback;
        const num = Number(raw);
        if (!Number.isFinite(num)) {
            throw new HttpException({ success: false, error: `${label} must be a valid number.` }, HttpStatus.BAD_REQUEST);
        }
        if (num < min) {
            throw new HttpException({ success: false, error: `${label} cannot be less than ${min}.` }, HttpStatus.BAD_REQUEST);
        }
        if (max !== undefined && num > max) {
            throw new HttpException({ success: false, error: `${label} cannot exceed ${max}.` }, HttpStatus.BAD_REQUEST);
        }
        return num;
    }

    private async assertCatalogOverrideAndNotes(
        supabase: any,
        organizationId: string | null | undefined,
        serviceName: string,
        unitPrice: number,
        discountPct: number,
        notes: string | null | undefined,
        category?: string | null,
    ) {
        const trimmedName = String(serviceName || '').trim();
        const trimmedNotes = String(notes || '').trim();
        const isOther = /^other(\s*\(custom item\))?$/i.test(trimmedName);

        if (isOther) {
            if (!trimmedNotes) {
                throw new HttpException(
                    { success: false, error: 'Please write a short reason for this custom item.' },
                    HttpStatus.BAD_REQUEST,
                );
            }
            return;
        }

        if (!organizationId || !trimmedName) return;

        const safeName = trimmedName.replace(/[%_]/g, '\\$&');
        let catQuery = supabase
            .from('opdesk_org_service_catalog')
            .select('service_name, service_type, service_cost, max_discount_pct')
            .eq('organization_id', organizationId)
            .eq('is_active', true)
            .ilike('service_name', safeName);

        const trimmedCat = String(category || '').trim();
        if (trimmedCat && trimmedCat !== 'Other' && trimmedCat !== 'General') {
            catQuery = catQuery.ilike('service_type', trimmedCat.replace(/[%_]/g, '\\$&'));
        }

        let { data: catalogItems } = await catQuery.limit(1);
        if ((!catalogItems || catalogItems.length === 0) && trimmedCat) {
            const fallback = await supabase
                .from('opdesk_org_service_catalog')
                .select('service_name, service_type, service_cost, max_discount_pct')
                .eq('organization_id', organizationId)
                .eq('is_active', true)
                .ilike('service_name', safeName)
                .limit(1);
            catalogItems = fallback.data;
        }

        const match = catalogItems?.[0];
        if (!match) {
            if (!trimmedNotes) {
                throw new HttpException(
                    { success: false, error: 'Please write a short reason because this item is not in the standard list.' },
                    HttpStatus.BAD_REQUEST,
                );
            }
            return;
        }

        const catalogCost = this.round2(Number(match.service_cost || 0));
        const maxDisc = Number(match.max_discount_pct ?? 100);
        const priceOverridden = Math.abs(this.round2(unitPrice) - catalogCost) > 0.01;
        const discountExceeded = discountPct > maxDisc;

        if ((priceOverridden || discountExceeded) && !trimmedNotes) {
            throw new HttpException(
                {
                    success: false,
                    error: priceOverridden
                        ? `Please write a short reason because the price was changed from ₹${catalogCost}.`
                        : `Please write a short reason because the discount is above the allowed ${maxDisc}%.`,
                },
                HttpStatus.BAD_REQUEST,
            );
        }
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const supabase = this.supabaseService.getClient();
        const { clinicId, organizationId } = await resolveClinicScope(supabase, req.v2User);
        const targetClinicId = isUuid(body?.clinic_id) ? body.clinic_id : clinicId;
        if (!targetClinicId) throw new HttpException({ success: false, error: 'Clinic context missing.' }, HttpStatus.BAD_REQUEST);

        const billDate = cleanDate(body?.bill_date) || this.todayIst();
        const invoiceNumber = cleanText(body?.invoice_number) || (await this.generateAtomicInvoice(supabase, targetClinicId, billDate));
        const patientName = cleanText(body?.patient_name);
        if (!patientName) {
            throw new HttpException({ success: false, error: 'Please enter the patient name.' }, HttpStatus.BAD_REQUEST);
        }
        const serviceName = cleanText(body?.service_name);
        if (!serviceName) {
            throw new HttpException({ success: false, error: 'Please choose or enter a service.' }, HttpStatus.BAD_REQUEST);
        }
        const category = cleanText(body?.category) || 'General';
        const qty = this.validateNumericField(body?.quantity, 'Qty', 1, undefined, 1);
        const unitPrice = this.validateNumericField(body?.unit_price, 'Price', 0, undefined, 0);
        const discountPct = this.validateNumericField(body?.discount_pct, 'Discount %', 0, 100, 0);
        const taxPct = this.validateNumericField(body?.tax_pct, 'Tax %', 0, 100, 0);
        const notes = cleanText(body?.notes);

        await this.assertCatalogOverrideAndNotes(supabase, organizationId, serviceName, unitPrice, discountPct, notes, category);

        const lineTotal = this.computeLineTotal(qty, unitPrice, discountPct, taxPct);

        const requestedStatus = (cleanText(body?.status) || '').toLowerCase();
        const hasPaidInput = body?.paid_amount !== undefined && body?.paid_amount !== '' && body?.paid_amount !== null;
        let paidAmount = hasPaidInput ? this.round2(this.validateNumericField(body.paid_amount, 'Paid now', 0, undefined, 0)) : 0;

        let status: string;
        if (requestedStatus === 'void') {
            status = 'void';
            paidAmount = 0;
        } else if (!hasPaidInput && requestedStatus === 'paid') {
            paidAmount = lineTotal;
            status = 'paid';
        } else {
            if (lineTotal > 0 && paidAmount > lineTotal + 0.001) {
                throw new HttpException(
                    { success: false, error: `Paid now cannot be more than the bill total (₹${lineTotal.toFixed(2)}).` },
                    HttpStatus.BAD_REQUEST,
                );
            }
            status = this.deriveStatus(lineTotal, paidAmount);
        }

        const rawMode = cleanText(body?.payment_mode);
        let normalizedMode: string | null = null;
        if (paidAmount > 0 && status !== 'void') {
            normalizedMode = rawMode ? this.validatePaymentModeStrict(rawMode) : 'cash';
        } else if (rawMode) {
            normalizedMode = this.normalizePaymentMode(rawMode);
        }

        const payload = {
            clinic_id: targetClinicId,
            bill_date: billDate,
            invoice_number: invoiceNumber,
            patient_id: isUuid(body?.patient_id) ? body.patient_id : null,
            patient_name: patientName,
            service_name: serviceName,
            category,
            quantity: qty,
            unit_price: unitPrice,
            discount_pct: discountPct,
            tax_pct: taxPct,
            line_total: lineTotal,
            paid_amount: paidAmount,
            status,
            payment_mode: paidAmount > 0 ? normalizedMode : null,
            notes,
            updated_at: new Date().toISOString(),
        };

        const { data, error } = await supabase.from('billing_ledger').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        let paymentMetaEntry: { count: number; collected: number; refunded: number; lastPaidDate: string | null; modes: string[] } | undefined;
        if (paidAmount > 0 && status !== 'void') {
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
                notes: status === 'partial' ? 'Part payment on bill creation' : 'Full payment on bill creation',
            });
            if (payErr) {
                await supabase.from('billing_ledger').delete().eq('id', data.id).eq('clinic_id', targetClinicId);
                throw new HttpException(
                    { success: false, error: 'Could not save payment receipt. Bill was not saved — please try again.' },
                    HttpStatus.BAD_REQUEST,
                );
            }
            paymentMetaEntry = {
                count: 1,
                collected: paidAmount,
                refunded: 0,
                lastPaidDate: billDate,
                modes: [normalizedMode || 'cash'],
            };
        }

        return { success: true, data: this.decorateBillRow(data, paymentMetaEntry) };
    }

    @Get(':id/payments')
    async getPayments(@Req() req: any, @Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid bill reference.' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) throw new HttpException({ success: false, error: 'Clinic context missing.' }, HttpStatus.BAD_REQUEST);

        const { data: bill, error: billErr } = await supabase
            .from('billing_ledger')
            .select('id, clinic_id, invoice_number, line_total, paid_amount, status')
            .in('clinic_id', clinicIds)
            .eq('id', id)
            .maybeSingle();

        if (billErr || !bill) {
            throw new HttpException({ success: false, error: 'Bill not found.' }, HttpStatus.NOT_FOUND);
        }

        const { data: payments, error } = await supabase
            .from('billing_payments')
            .select('id, clinic_id, billing_id, receipt_number, entry_type, amount, payment_mode, reference_no, paid_date, paid_at, collected_by, source, notes, created_at')
            .eq('clinic_id', bill.clinic_id)
            .eq('billing_id', id)
            .order('paid_date', { ascending: false })
            .order('created_at', { ascending: false });

        if (error) throw new HttpException({ success: false, error: 'Could not load payment receipts.' }, HttpStatus.BAD_REQUEST);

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

        const metaMap = await this.loadPaymentMeta(supabase, [bill.clinic_id], [bill.id]);
        return {
            success: true,
            data: enriched,
            bill: this.decorateBillRow(bill, metaMap.get(bill.id)),
        };
    }

    @Post(':id/payments')
    async recordPayment(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid bill reference.' }, HttpStatus.BAD_REQUEST);
        const entryType = String(body?.entry_type || 'payment').trim().toLowerCase() === 'refund' ? 'refund' : 'payment';
        if (entryType === 'refund' && !this.isAdminUser(req.v2User)) {
            throw new HttpException(
                { success: false, error: 'Only an admin can record a refund.' },
                HttpStatus.FORBIDDEN,
            );
        }

        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) throw new HttpException({ success: false, error: 'Clinic context missing.' }, HttpStatus.BAD_REQUEST);

        const { data: existing, error: fetchErr } = await supabase
            .from('billing_ledger')
            .select('*')
            .in('clinic_id', clinicIds)
            .eq('id', id)
            .maybeSingle();

        if (fetchErr || !existing) {
            throw new HttpException({ success: false, error: 'Bill not found.' }, HttpStatus.NOT_FOUND);
        }

        const existingStatus = String(existing.status || '').toLowerCase();
        if (existingStatus === 'void' && entryType === 'payment') {
            throw new HttpException(
                { success: false, error: 'Cannot take payment on a cancelled bill.' },
                HttpStatus.BAD_REQUEST,
            );
        }

        const amount = this.round2(cleanNumber(body?.amount, 0));
        if (!Number.isFinite(amount) || amount <= 0) {
            throw new HttpException({ success: false, error: 'Please enter an amount greater than ₹0.' }, HttpStatus.BAD_REQUEST);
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
                    { success: false, error: `Amount cannot be more than the due amount (₹${remaining.toFixed(2)}).` },
                    HttpStatus.BAD_REQUEST,
                );
            }
            newPaid = Math.min(total, this.round2(currentPaid + amount));
        } else {
            if (currentPaid <= 0) {
                throw new HttpException({ success: false, error: 'There is no paid amount to refund.' }, HttpStatus.BAD_REQUEST);
            }
            if (amount > currentPaid + 0.001) {
                throw new HttpException(
                    { success: false, error: `Refund cannot be more than the paid amount (₹${currentPaid.toFixed(2)}).` },
                    HttpStatus.BAD_REQUEST,
                );
            }
            newPaid = Math.max(0, this.round2(currentPaid - amount));
        }

        const nextStatus = existingStatus === 'void' ? 'void' : this.deriveStatus(total, newPaid);
        const mode = this.validatePaymentModeStrict(body?.payment_mode || body?.mode || existing.payment_mode || 'cash');
        const paidDate = cleanDate(body?.paid_date) || this.todayIst();

        let updateQuery = supabase
            .from('billing_ledger')
            .update({
                paid_amount: newPaid,
                status: nextStatus,
                ...(entryType === 'payment' ? { payment_mode: mode } : {}),
                updated_at: new Date().toISOString(),
            })
            .eq('id', id)
            .in('clinic_id', clinicIds);

        if (existing.paid_amount === null || existing.paid_amount === undefined) {
            updateQuery = updateQuery.is('paid_amount', null);
        } else {
            updateQuery = updateQuery.eq('paid_amount', existing.paid_amount);
        }

        const { data: updatedLedger, error: updateErr } = await updateQuery.select().maybeSingle();
        if (updateErr) throw new HttpException({ success: false, error: updateErr.message }, HttpStatus.BAD_REQUEST);
        if (!updatedLedger) {
            throw new HttpException(
                { success: false, error: 'Someone else updated this bill at the same time. Please refresh and try again.' },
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
                .eq('id', existing.id)
                .eq('clinic_id', existing.clinic_id);
            throw new HttpException(
                { success: false, error: 'Could not save payment receipt. Please try again.' },
                HttpStatus.BAD_REQUEST,
            );
        }

        const paymentMeta = await this.loadPaymentMeta(supabase, [existing.clinic_id], [existing.id]);
        return {
            success: true,
            payment: {
                ...savedPayment,
                amount: this.round2(Number(savedPayment.amount || 0)),
                collected_by_name: req.v2User?.name || req.v2User?.email || null,
            },
            data: this.decorateBillRow(updatedLedger, paymentMeta.get(existing.id)),
        };
    }

    @Patch(':id')
    async update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid bill reference.' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicIds, organizationId } = await resolveClinicScope(supabase, req.v2User);

        const { data: existing, error: fetchErr } = await supabase
            .from('billing_ledger')
            .select('*')
            .in('clinic_id', clinicIds)
            .eq('id', id)
            .maybeSingle();

        if (fetchErr || !existing) {
            throw new HttpException({ success: false, error: 'Bill not found.' }, HttpStatus.NOT_FOUND);
        }

        if (body.paid_amount !== undefined) {
            throw new HttpException(
                { success: false, error: 'Paid amount on a saved bill cannot be edited directly. Use Take payment or Refund.' },
                HttpStatus.BAD_REQUEST,
            );
        }

        const existingStatus = String(existing.status || 'unpaid').toLowerCase();
        const patch: Record<string, any> = { updated_at: new Date().toISOString() };

        if (body.status !== undefined) {
            const reqStatus = String(body.status || '').trim().toLowerCase();
            if (reqStatus !== existingStatus && reqStatus !== 'void') {
                throw new HttpException(
                    { success: false, error: 'Status on a saved bill can only be changed to Cancel bill.' },
                    HttpStatus.BAD_REQUEST,
                );
            }
            patch.status = reqStatus;
        }

        if (body.bill_date !== undefined) patch.bill_date = cleanDate(body.bill_date) || existing.bill_date;
        if (body.invoice_number !== undefined) patch.invoice_number = cleanText(body.invoice_number);
        if (body.patient_name !== undefined) {
            const pn = cleanText(body.patient_name);
            if (!pn) throw new HttpException({ success: false, error: 'Patient name cannot be empty.' }, HttpStatus.BAD_REQUEST);
            patch.patient_name = pn;
        }
        if (body.service_name !== undefined) {
            const sn = cleanText(body.service_name);
            if (!sn) throw new HttpException({ success: false, error: 'Service cannot be empty.' }, HttpStatus.BAD_REQUEST);
            patch.service_name = sn;
        }
        if (body.category !== undefined) patch.category = cleanText(body.category) || 'General';
        if (body.quantity !== undefined) patch.quantity = this.validateNumericField(body.quantity, 'Qty', 1, undefined, 1);
        if (body.unit_price !== undefined) patch.unit_price = this.validateNumericField(body.unit_price, 'Price', 0, undefined, 0);
        if (body.discount_pct !== undefined) patch.discount_pct = this.validateNumericField(body.discount_pct, 'Discount %', 0, 100, 0);
        if (body.tax_pct !== undefined) patch.tax_pct = this.validateNumericField(body.tax_pct, 'Tax %', 0, 100, 0);
        if (body.payment_mode !== undefined) {
            patch.payment_mode = cleanText(body.payment_mode) ? this.normalizePaymentMode(body.payment_mode) : null;
        }
        if (body.notes !== undefined) patch.notes = cleanText(body.notes);

        const pricingChanged =
            body.quantity !== undefined ||
            body.unit_price !== undefined ||
            body.discount_pct !== undefined ||
            body.tax_pct !== undefined;

        if (
            body.service_name !== undefined ||
            body.unit_price !== undefined ||
            body.discount_pct !== undefined ||
            body.notes !== undefined
        ) {
            await this.assertCatalogOverrideAndNotes(
                supabase,
                organizationId,
                patch.service_name ?? existing.service_name,
                patch.unit_price ?? Number(existing.unit_price || 0),
                patch.discount_pct ?? Number(existing.discount_pct || 0),
                patch.notes !== undefined ? patch.notes : existing.notes,
                patch.category ?? existing.category,
            );
        }

        const existingPaid = this.computeEffectivePaid(existing);
        let nextLineTotal = this.round2(Number(existing.line_total || 0));
        if (pricingChanged) {
            nextLineTotal = this.computeLineTotal(
                patch.quantity ?? Math.max(1, Number(existing.quantity || 1)),
                patch.unit_price ?? Math.max(0, Number(existing.unit_price || 0)),
                patch.discount_pct ?? Math.max(0, Number(existing.discount_pct || 0)),
                patch.tax_pct ?? Math.max(0, Number(existing.tax_pct || 0)),
            );
            if (existingStatus !== 'void' && nextLineTotal + 0.001 < existingPaid) {
                throw new HttpException(
                    { success: false, error: `Total cannot be less than the amount already paid (₹${existingPaid.toFixed(2)}). Issue a refund first.` },
                    HttpStatus.BAD_REQUEST,
                );
            }
            patch.line_total = nextLineTotal;
            if ((patch.status ?? existingStatus) !== 'void') {
                patch.status = this.deriveStatus(nextLineTotal, existingPaid);
            }
        }

        const { data, error } = await supabase
            .from('billing_ledger')
            .update(patch)
            .eq('id', id)
            .in('clinic_id', clinicIds)
            .select()
            .single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const paymentMeta = await this.loadPaymentMeta(supabase, [existing.clinic_id], [id]);
        return { success: true, data: this.decorateBillRow(data, paymentMeta.get(id)) };
    }

    @Delete(':id')
    async remove(@Req() req: any, @Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid bill reference.' }, HttpStatus.BAD_REQUEST);
        if (!this.isAdminUser(req.v2User)) {
            throw new HttpException({ success: false, error: 'Only an admin can delete a bill.' }, HttpStatus.FORBIDDEN);
        }

        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) throw new HttpException({ success: false, error: 'Clinic context missing.' }, HttpStatus.BAD_REQUEST);

        const { data: existing, error: fetchErr } = await supabase
            .from('billing_ledger')
            .select('id, clinic_id')
            .eq('id', id)
            .in('clinic_id', clinicIds)
            .maybeSingle();

        if (fetchErr || !existing) {
            throw new HttpException({ success: false, error: 'Bill not found.' }, HttpStatus.NOT_FOUND);
        }

        const { data: receipts, error: recErr } = await supabase
            .from('billing_payments')
            .select('id')
            .eq('clinic_id', existing.clinic_id)
            .eq('billing_id', id)
            .limit(1);

        if (recErr) throw new HttpException({ success: false, error: 'Could not check payment receipts.' }, HttpStatus.BAD_REQUEST);
        if (receipts && receipts.length > 0) {
            throw new HttpException(
                { success: false, error: 'This bill has payments recorded and cannot be deleted. Use Cancel bill instead.' },
                HttpStatus.CONFLICT,
            );
        }

        const { error } = await supabase
            .from('billing_ledger')
            .delete()
            .eq('id', id)
            .in('clinic_id', clinicIds);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true };
    }

    @Post('import')
    async importRows(@Req() req: any, @Body() body: { rows: any[]; overwrite?: boolean }) {
        const supabase = this.supabaseService.getClient();
        const { clinicId, clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (!clinicId || clinicIds.length === 0) {
            throw new HttpException({ success: false, error: 'Clinic context missing.' }, HttpStatus.BAD_REQUEST);
        }

        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const overwrite = Boolean(body?.overwrite);
        const today = this.todayIst();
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

                const rawClinicId = cleanText(r?.clinic_id);
                if (rawClinicId) {
                    if (!isUuid(rawClinicId) || !clinicIds.includes(rawClinicId)) {
                        errors.push({ row: i + 1, error: 'Row belongs to a clinic you do not have access to.' });
                        skipped++;
                        continue;
                    }
                }
                const targetClinicId = rawClinicId || clinicId;
                const billDate = cleanDate(r?.bill_date) || today;
                const qty = Math.max(1, cleanNumber(r?.quantity, 1));
                const unitPrice = Math.max(0, cleanNumber(r?.unit_price, 0));
                const discountPct = Math.min(100, Math.max(0, cleanNumber(r?.discount_pct, 0)));
                const taxPct = Math.min(100, Math.max(0, cleanNumber(r?.tax_pct, 0)));
                const lineTotal =
                    unitPrice > 0
                        ? this.computeLineTotal(qty, unitPrice, discountPct, taxPct)
                        : r?.line_total !== undefined && r?.line_total !== ''
                            ? Math.max(0, this.round2(cleanNumber(r.line_total, 0)))
                            : 0;
                const targetPaid = Math.max(0, this.round2(cleanNumber(r?.paid_amount, 0)));
                const requestedStatus = (cleanText(r?.status) || '').toLowerCase();
                const isVoidReq = requestedStatus === 'void' || requestedStatus === 'cancelled' || requestedStatus === 'canceled';
                const rawMode = cleanText(r?.payment_mode);
                const normalizedMode = rawMode ? this.normalizePaymentMode(rawMode) : 'cash';

                const importHash = computeImportHash('v2_bill', [
                    targetClinicId,
                    billDate,
                    cleanText(r?.invoice_number),
                    patientName,
                    serviceName,
                    lineTotal,
                ]);

                let existingRow: any = null;
                if (isUuid(r?.id)) {
                    const { data: foundById } = await supabase
                        .from('billing_ledger')
                        .select('*')
                        .eq('id', r.id)
                        .in('clinic_id', clinicIds)
                        .maybeSingle();
                    if (!foundById) {
                        errors.push({ row: i + 1, error: 'Bill ID not found in your clinic — row skipped.' });
                        skipped++;
                        continue;
                    }
                    existingRow = foundById;
                } else {
                    const { data: foundByHash } = await supabase
                        .from('billing_ledger')
                        .select('*')
                        .eq('import_hash', importHash)
                        .in('clinic_id', clinicIds)
                        .maybeSingle();
                    existingRow = foundByHash || null;
                }

                if (existingRow) {
                    if (!overwrite) {
                        skipped++;
                        continue;
                    }

                    const receiptsNet = await this.sumReceiptsNet(supabase, [existingRow.clinic_id], existingRow.id);
                    const existingPaid = this.computeEffectivePaid(existingRow);
                    let nextPaid = existingPaid;
                    let paidWasLower = false;

                    if (!isVoidReq) {
                        if (targetPaid > receiptsNet + 0.001) {
                            const diff = this.round2(targetPaid - receiptsNet);
                            if (lineTotal > 0 && targetPaid > lineTotal + 0.001) {
                                errors.push({
                                    row: i + 1,
                                    error: `Paid (₹${targetPaid}) is more than bill total (₹${lineTotal}) — row skipped.`,
                                });
                                skipped++;
                                continue;
                            }
                            const receiptNumber = await this.generateAtomicReceipt(supabase, existingRow.clinic_id, today);
                            const { error: payErr } = await supabase.from('billing_payments').insert({
                                clinic_id: existingRow.clinic_id,
                                billing_id: existingRow.id,
                                receipt_number: receiptNumber,
                                entry_type: 'payment',
                                amount: diff,
                                payment_mode: normalizedMode,
                                paid_date: today,
                                paid_at: new Date().toISOString(),
                                collected_by: isUuid(req.v2User?.id) ? req.v2User.id : null,
                                source: 'import',
                                notes: 'Difference from Excel import',
                            });
                            if (payErr) throw payErr;
                            nextPaid = targetPaid;
                        } else if (targetPaid < receiptsNet - 0.001) {
                            nextPaid = existingPaid;
                            paidWasLower = true;
                            errors.push({
                                row: i + 1,
                                error: `${existingRow.invoice_number || patientName}: Excel Paid (₹${targetPaid}) is lower than receipts total (₹${receiptsNet}). Kept old Paid (₹${existingPaid}).`,
                            });
                        } else {
                            nextPaid = Math.max(existingPaid, targetPaid);
                        }
                    }

                    const nextStatus = isVoidReq ? 'void' : this.deriveStatus(lineTotal, nextPaid);
                    const payload: Record<string, any> = {
                        bill_date: billDate,
                        patient_name: patientName,
                        service_name: serviceName,
                        category: cleanText(r?.category) || existingRow.category || 'General',
                        quantity: qty,
                        unit_price: unitPrice,
                        discount_pct: discountPct,
                        tax_pct: taxPct,
                        line_total: lineTotal,
                        paid_amount: nextPaid,
                        status: nextStatus,
                        payment_mode: nextPaid > 0 ? (rawMode ? normalizedMode : existingRow.payment_mode || 'cash') : existingRow.payment_mode,
                        notes: cleanText(r?.notes) ?? existingRow.notes,
                        import_hash: existingRow.import_hash || importHash,
                        updated_at: new Date().toISOString(),
                    };
                    if (cleanText(r?.invoice_number)) payload.invoice_number = cleanText(r.invoice_number);

                    const { error } = await supabase
                        .from('billing_ledger')
                        .update(payload)
                        .eq('id', existingRow.id)
                        .in('clinic_id', clinicIds);
                    if (error) throw error;
                    updated++;
                } else {
                    if (!isVoidReq && lineTotal > 0 && targetPaid > lineTotal + 0.001) {
                        errors.push({
                            row: i + 1,
                            error: `Paid (₹${targetPaid}) is more than bill total (₹${lineTotal}) — row skipped.`,
                        });
                        skipped++;
                        continue;
                    }
                    const nextPaid = isVoidReq ? 0 : targetPaid;
                    const nextStatus = isVoidReq ? 'void' : this.deriveStatus(lineTotal, nextPaid);
                    const payload: Record<string, any> = {
                        clinic_id: targetClinicId,
                        bill_date: billDate,
                        invoice_number: cleanText(r?.invoice_number) || (await this.generateAtomicInvoice(supabase, targetClinicId, billDate)),
                        patient_id: isUuid(r?.patient_id) ? r.patient_id : null,
                        patient_name: patientName,
                        service_name: serviceName,
                        category: cleanText(r?.category) || 'General',
                        quantity: qty,
                        unit_price: unitPrice,
                        discount_pct: discountPct,
                        tax_pct: taxPct,
                        line_total: lineTotal,
                        paid_amount: nextPaid,
                        status: nextStatus,
                        payment_mode: nextPaid > 0 ? normalizedMode : null,
                        notes: cleanText(r?.notes),
                        import_hash: importHash,
                        updated_at: new Date().toISOString(),
                    };
                    const { data: created, error } = await supabase.from('billing_ledger').insert([payload]).select().single();
                    if (error) throw error;

                    if (nextPaid > 0 && !isVoidReq) {
                        const receiptNumber = await this.generateAtomicReceipt(supabase, targetClinicId, billDate);
                        const { error: payErr } = await supabase.from('billing_payments').insert({
                            clinic_id: targetClinicId,
                            billing_id: created.id,
                            receipt_number: receiptNumber,
                            entry_type: 'payment',
                            amount: nextPaid,
                            payment_mode: normalizedMode,
                            paid_date: billDate,
                            paid_at: new Date().toISOString(),
                            collected_by: isUuid(req.v2User?.id) ? req.v2User.id : null,
                            source: 'import',
                            notes: 'Initial payment from Excel import',
                        });
                        if (payErr) {
                            await supabase.from('billing_ledger').delete().eq('id', created.id).eq('clinic_id', targetClinicId);
                            throw payErr;
                        }
                    }
                    inserted++;
                }
            } catch (err: any) {
                errors.push({ row: i + 1, error: err?.message || 'Import error' });
            }
        }

        return { success: true, inserted, updated, skipped, errors };
    }
}
