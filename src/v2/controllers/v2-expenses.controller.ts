import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanDate, cleanNumber, cleanText, computeImportHash, isUuid, parsePagination, resolveClinicScope } from '../v2-excel.helper';

@Controller('api/v2/expenses')
@UseGuards(V2AuthGuard)
export class V2ExpensesController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    @Get()
    async list(
        @Req() req: any,
        @Query('page') pageStr = '1',
        @Query('limit') limitStr = '100',
        @Query('search') search?: string,
    ) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, data: [], total: 0, page: 1, limit: 100, totalPages: 1 };

        const { page, limit, from, to } = parsePagination(pageStr, limitStr, 100);
        let query = supabase
            .from('opdesk_expenses')
            .select('*', { count: 'exact' })
            .in('clinic_id', clinicIds)
            .order('expense_date', { ascending: false })
            .order('created_at', { ascending: false });

        if (search?.trim()) {
            const s = search.trim();
            query = query.or(`vendor_name.ilike.%${s}%,fee_type.ilike.%${s}%,notes.ilike.%${s}%`);
        }

        const { data, count, error } = await query.range(from, to);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        const rows = data || [];
        const total = count ?? rows.length;
        return {
            success: true,
            data: rows,
            total,
            page,
            limit,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        };
    }

    @Get('vendors')
    async vendors(@Req() req: any) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, data: [] };

        const { data, error } = await supabase
            .from('opdesk_expenses')
            .select('vendor_name')
            .in('clinic_id', clinicIds)
            .limit(1000);

        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const unique = Array.from(
            new Set((data || []).map((r: any) => String(r.vendor_name || '').trim()).filter(Boolean)),
        ).sort((a, b) => a.localeCompare(b));

        return { success: true, data: unique };
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const supabase = this.supabaseService.getClient();
        const { clinicId, organizationId } = await resolveClinicScope(supabase, req.v2User);
        const targetClinicId = isUuid(body?.clinic_id) ? body.clinic_id : clinicId;
        if (!targetClinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const vendorName = cleanText(body?.vendor_name) || 'General Vendor';
        const direction = body?.direction === 'cash_in' ? 'cash_in' : 'cash_out';
        const paymentStatus = body?.payment_status === 'payable' ? 'payable' : 'paid';

        const payload = {
            organization_id: organizationId,
            clinic_id: targetClinicId,
            expense_date: cleanDate(body?.expense_date) || new Date().toISOString().slice(0, 10),
            direction,
            vendor_name: vendorName,
            fee_type: cleanText(body?.fee_type),
            amount: Math.max(0, cleanNumber(body?.amount, 0)),
            payment_status: paymentStatus,
            payment_mode: cleanText(body?.payment_mode),
            notes: cleanText(body?.notes),
            created_by: req.v2User?.id || null,
            updated_at: new Date().toISOString(),
        };

        const { data, error } = await supabase.from('opdesk_expenses').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Patch(':id')
    async update(@Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid expense id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const patch: Record<string, any> = { updated_at: new Date().toISOString() };

        if (body.expense_date !== undefined) patch.expense_date = cleanDate(body.expense_date);
        if (body.direction !== undefined) patch.direction = body.direction === 'cash_in' ? 'cash_in' : 'cash_out';
        if (body.vendor_name !== undefined) patch.vendor_name = cleanText(body.vendor_name) || 'General Vendor';
        if (body.fee_type !== undefined) patch.fee_type = cleanText(body.fee_type);
        if (body.amount !== undefined) patch.amount = Math.max(0, cleanNumber(body.amount, 0));
        if (body.payment_status !== undefined) patch.payment_status = body.payment_status === 'payable' ? 'payable' : 'paid';
        if (body.payment_mode !== undefined) patch.payment_mode = cleanText(body.payment_mode);
        if (body.notes !== undefined) patch.notes = cleanText(body.notes);

        const { data, error } = await supabase.from('opdesk_expenses').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Delete(':id')
    async remove(@Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid expense id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { error } = await supabase.from('opdesk_expenses').delete().eq('id', id);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true };
    }

    @Post('import')
    async importRows(@Req() req: any, @Body() body: { rows: any[]; overwrite?: boolean }) {
        const supabase = this.supabaseService.getClient();
        const { clinicId, organizationId } = await resolveClinicScope(supabase, req.v2User);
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
                const vendorName = cleanText(r?.vendor_name);
                if (!vendorName) {
                    skipped++;
                    continue;
                }

                const targetClinicId = isUuid(r?.clinic_id) ? r.clinic_id : clinicId;
                const expenseDate = cleanDate(r?.expense_date) || new Date().toISOString().slice(0, 10);
                const direction = String(r?.direction || '').toLowerCase() === 'cash_in' ? 'cash_in' : 'cash_out';
                const amount = Math.max(0, cleanNumber(r?.amount, 0));
                const feeType = cleanText(r?.fee_type);

                const importHash = computeImportHash('v2_exp', [
                    targetClinicId,
                    expenseDate,
                    direction,
                    vendorName,
                    feeType,
                    amount,
                    cleanText(r?.notes),
                ]);

                let existingId: string | null = isUuid(r?.id) ? r.id : null;
                if (!existingId) {
                    const { data: found } = await supabase
                        .from('opdesk_expenses')
                        .select('id')
                        .eq('import_hash', importHash)
                        .maybeSingle();
                    existingId = found?.id || null;
                }

                const payload = {
                    organization_id: organizationId,
                    clinic_id: targetClinicId,
                    expense_date: expenseDate,
                    direction,
                    vendor_name: vendorName,
                    fee_type: feeType,
                    amount,
                    payment_status: String(r?.payment_status || '').toLowerCase() === 'payable' ? 'payable' : 'paid',
                    payment_mode: cleanText(r?.payment_mode),
                    notes: cleanText(r?.notes),
                    import_hash: importHash,
                    created_by: req.v2User?.id || null,
                    updated_at: new Date().toISOString(),
                };

                if (existingId) {
                    if (overwrite) {
                        const { error } = await supabase.from('opdesk_expenses').update(payload).eq('id', existingId);
                        if (error) throw error;
                        updated++;
                    } else {
                        skipped++;
                    }
                } else {
                    const { error } = await supabase.from('opdesk_expenses').insert([payload]);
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
