import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanDate, cleanNumber, cleanText, isUuid, resolveClinicScope } from '../v2-excel.helper';

@Controller('api/v2/op-visits')
@UseGuards(V2AuthGuard)
export class V2OpVisitsController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    @Get()
    async list(@Req() req: any, @Query('limit') limitStr = '500', @Query('search') search?: string) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, data: [], total: 0 };

        const limit = Math.min(2000, Math.max(1, Number(limitStr) || 500));
        let query = supabase
            .from('opdesk_sakhi_clinic_appointments')
            .select('id, clinic_id, patient_id, doctor_id, appointment_date, start_time, patient_name_snapshot, patient_phone_snapshot, doctor_name_snapshot, type, status, visit_reason, token_number, created_at')
            .in('clinic_id', clinicIds)
            .order('appointment_date', { ascending: false })
            .order('start_time', { ascending: false })
            .limit(limit);

        if (search?.trim()) {
            const s = search.trim();
            query = query.or(`patient_name_snapshot.ilike.%${s}%,patient_phone_snapshot.ilike.%${s}%,doctor_name_snapshot.ilike.%${s}%`);
        }

        const { data, error } = await query;
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const rows = (data || []).map((r: any) => ({
            id: r.id,
            clinic_id: r.clinic_id,
            patient_id: r.patient_id,
            doctor_id: r.doctor_id,
            appointment_date: r.appointment_date,
            start_time: r.start_time,
            patient_name: r.patient_name_snapshot || '',
            patient_phone: r.patient_phone_snapshot || '',
            doctor_name: r.doctor_name_snapshot || '',
            type: r.type || 'Consultation',
            status: r.status || 'Scheduled',
            visit_reason: r.visit_reason || '',
            token_number: r.token_number ?? null,
        }));

        return { success: true, data: rows, total: rows.length };
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const supabase = this.supabaseService.getClient();
        const { clinicId } = await resolveClinicScope(supabase, req.v2User);
        const targetClinicId = isUuid(body?.clinic_id) ? body.clinic_id : clinicId;
        if (!targetClinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const apptDate = cleanDate(body?.appointment_date) || new Date().toISOString().slice(0, 10);
        const startTime = cleanText(body?.start_time) || '09:00:00';

        const payload = {
            clinic_id: targetClinicId,
            patient_id: isUuid(body?.patient_id) ? body.patient_id : null,
            doctor_id: isUuid(body?.doctor_id) ? body.doctor_id : null,
            appointment_date: apptDate,
            start_time: startTime.length === 5 ? `${startTime}:00` : startTime,
            patient_name_snapshot: cleanText(body?.patient_name) || 'Walk-in Patient',
            patient_phone_snapshot: cleanText(body?.patient_phone) || '',
            doctor_name_snapshot: cleanText(body?.doctor_name) || '',
            type: cleanText(body?.type) || 'Consultation',
            status: cleanText(body?.status) || 'Scheduled',
            visit_reason: cleanText(body?.visit_reason) || 'Consultation',
            token_number: body?.token_number !== undefined && body?.token_number !== '' ? cleanNumber(body.token_number, 0) : null,
        };

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_appointments').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return {
            success: true,
            data: {
                ...data,
                patient_name: data.patient_name_snapshot || '',
                patient_phone: data.patient_phone_snapshot || '',
                doctor_name: data.doctor_name_snapshot || '',
            },
        };
    }

    @Patch(':id')
    async update(@Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid op-visit id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const patch: Record<string, any> = {};

        if (body.appointment_date !== undefined) patch.appointment_date = cleanDate(body.appointment_date);
        if (body.start_time !== undefined) {
            const st = cleanText(body.start_time);
            patch.start_time = st && st.length === 5 ? `${st}:00` : st;
        }
        if (body.patient_name !== undefined) patch.patient_name_snapshot = cleanText(body.patient_name);
        if (body.patient_phone !== undefined) patch.patient_phone_snapshot = cleanText(body.patient_phone);
        if (body.doctor_name !== undefined) patch.doctor_name_snapshot = cleanText(body.doctor_name);
        if (body.type !== undefined) patch.type = cleanText(body.type);
        if (body.status !== undefined) patch.status = cleanText(body.status);
        if (body.visit_reason !== undefined) patch.visit_reason = cleanText(body.visit_reason);
        if (body.token_number !== undefined) patch.token_number = body.token_number === '' || body.token_number === null ? null : cleanNumber(body.token_number, 0);

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_appointments').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return {
            success: true,
            data: {
                ...data,
                patient_name: data.patient_name_snapshot || '',
                patient_phone: data.patient_phone_snapshot || '',
                doctor_name: data.doctor_name_snapshot || '',
            },
        };
    }

    @Delete(':id')
    async remove(@Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid op-visit id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { error } = await supabase.from('opdesk_sakhi_clinic_appointments').delete().eq('id', id);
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
                if (!patientName) {
                    skipped++;
                    continue;
                }
                const st = cleanText(r?.start_time) || '09:00:00';
                const payload = {
                    clinic_id: isUuid(r?.clinic_id) ? r.clinic_id : clinicId,
                    appointment_date: cleanDate(r?.appointment_date) || new Date().toISOString().slice(0, 10),
                    start_time: st.length === 5 ? `${st}:00` : st,
                    patient_name_snapshot: patientName,
                    patient_phone_snapshot: cleanText(r?.patient_phone) || '',
                    doctor_name_snapshot: cleanText(r?.doctor_name) || '',
                    type: cleanText(r?.type) || 'Consultation',
                    status: cleanText(r?.status) || 'Scheduled',
                    visit_reason: cleanText(r?.visit_reason) || 'Consultation',
                    token_number: r?.token_number !== undefined && r?.token_number !== '' ? cleanNumber(r.token_number, 0) : null,
                };

                if (isUuid(r?.id)) {
                    if (overwrite) {
                        const { error } = await supabase.from('opdesk_sakhi_clinic_appointments').update(payload).eq('id', r.id);
                        if (error) throw error;
                        updated++;
                    } else {
                        skipped++;
                    }
                } else {
                    const { error } = await supabase.from('opdesk_sakhi_clinic_appointments').insert([payload]);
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
