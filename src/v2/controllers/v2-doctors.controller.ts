import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanNumber, cleanText, isUuid, resolveClinicScope } from '../v2-excel.helper';

@Controller('api/v2/doctors')
@UseGuards(V2AuthGuard)
export class V2DoctorsController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    @Get()
    async list(@Req() req: any, @Query('search') search?: string) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, data: [], doctors: [], total: 0 };

        const { data: doctors } = await supabase
            .from('opdesk_sakhi_clinic_users')
            .select('id, first_name, last_name, email, specialization, clinic_id, is_active')
            .in('clinic_id', clinicIds)
            .ilike('role', '%doctor%');

        const docMap = new Map<string, string>();
        const docList = (doctors || []).map((d: any) => {
            const fullName = [d.first_name, d.last_name].filter(Boolean).join(' ').trim() || d.email;
            docMap.set(d.id, fullName);
            return { id: d.id, name: fullName, email: d.email, specialization: d.specialization, clinic_id: d.clinic_id };
        });

        const { data: schedules, error } = await supabase
            .from('opdesk_sakhi_clinic_doctor_schedules')
            .select('*')
            .in('clinic_id', clinicIds)
            .order('day_of_week', { ascending: true })
            .order('start_time', { ascending: true });

        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        let rows = (schedules || []).map((s: any) => ({
            ...s,
            doctor_name: docMap.get(s.doctor_id) || 'Unknown Doctor',
        }));

        if (search?.trim()) {
            const q = search.trim().toLowerCase();
            rows = rows.filter(
                (r: any) =>
                    String(r.doctor_name || '').toLowerCase().includes(q) ||
                    String(r.session_name || '').toLowerCase().includes(q),
            );
        }

        return { success: true, data: rows, doctors: docList, total: rows.length };
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const supabase = this.supabaseService.getClient();
        const { clinicId } = await resolveClinicScope(supabase, req.v2User);
        const targetClinicId = isUuid(body?.clinic_id) ? body.clinic_id : clinicId;
        if (!targetClinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        if (!isUuid(body?.doctor_id)) {
            throw new HttpException({ success: false, error: 'Valid doctor_id is required' }, HttpStatus.BAD_REQUEST);
        }

        const payload = {
            clinic_id: targetClinicId,
            doctor_id: body.doctor_id,
            day_of_week: Math.min(6, Math.max(0, cleanNumber(body.day_of_week, 1))),
            session_name: cleanText(body.session_name) || 'General Session',
            start_time: cleanText(body.start_time) || '09:00:00',
            end_time: cleanText(body.end_time) || '13:00:00',
            slot_duration_minutes: Math.max(5, cleanNumber(body.slot_duration_minutes, 15)),
            slot_capacity: Math.max(1, cleanNumber(body.slot_capacity, 1)),
            room_number: cleanText(body.room_number),
            is_active: body.is_active !== false,
        };

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_doctor_schedules').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Patch(':id')
    async update(@Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid schedule id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const patch: Record<string, any> = { updated_at: new Date().toISOString() };

        if (body.day_of_week !== undefined) patch.day_of_week = Math.min(6, Math.max(0, cleanNumber(body.day_of_week, 1)));
        if (body.session_name !== undefined) patch.session_name = cleanText(body.session_name) || 'General Session';
        if (body.start_time !== undefined) patch.start_time = cleanText(body.start_time);
        if (body.end_time !== undefined) patch.end_time = cleanText(body.end_time);
        if (body.slot_duration_minutes !== undefined) patch.slot_duration_minutes = Math.max(5, cleanNumber(body.slot_duration_minutes, 15));
        if (body.room_number !== undefined) patch.room_number = cleanText(body.room_number);
        if (body.is_active !== undefined) patch.is_active = Boolean(body.is_active);

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_doctor_schedules').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Delete(':id')
    async remove(@Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid schedule id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { error } = await supabase.from('opdesk_sakhi_clinic_doctor_schedules').delete().eq('id', id);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true };
    }

    @Post('import')
    async importRows(@Req() req: any, @Body() body: { rows: any[]; overwrite?: boolean }) {
        const supabase = this.supabaseService.getClient();
        const { clinicId, clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (!clinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const { data: doctors } = await supabase
            .from('opdesk_sakhi_clinic_users')
            .select('id, first_name, last_name, email')
            .in('clinic_id', clinicIds);

        const nameToDocId = new Map<string, string>();
        for (const d of doctors || []) {
            const full = [d.first_name, d.last_name].filter(Boolean).join(' ').trim().toLowerCase();
            if (full) nameToDocId.set(full, d.id);
            if (d.email) nameToDocId.set(String(d.email).toLowerCase(), d.id);
        }

        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const overwrite = Boolean(body?.overwrite);
        let inserted = 0;
        let updated = 0;
        let skipped = 0;
        const errors: Array<{ row: number; error: string }> = [];

        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            try {
                let doctorId = isUuid(r?.doctor_id) ? r.doctor_id : null;
                if (!doctorId && r?.doctor_name) {
                    doctorId = nameToDocId.get(String(r.doctor_name).trim().toLowerCase()) || null;
                }
                if (!doctorId) {
                    errors.push({ row: i + 1, error: 'Could not resolve doctor_id / doctor_name' });
                    continue;
                }

                const payload = {
                    clinic_id: isUuid(r?.clinic_id) ? r.clinic_id : clinicId,
                    doctor_id: doctorId,
                    day_of_week: Math.min(6, Math.max(0, cleanNumber(r?.day_of_week, 1))),
                    session_name: cleanText(r?.session_name) || 'General Session',
                    start_time: cleanText(r?.start_time) || '09:00:00',
                    end_time: cleanText(r?.end_time) || '13:00:00',
                    slot_duration_minutes: Math.max(5, cleanNumber(r?.slot_duration_minutes, 15)),
                    slot_capacity: Math.max(1, cleanNumber(r?.slot_capacity, 1)),
                    room_number: cleanText(r?.room_number),
                    is_active: r?.is_active !== false && String(r?.is_active).toLowerCase() !== 'false',
                };

                if (isUuid(r?.id)) {
                    if (overwrite) {
                        const { error } = await supabase.from('opdesk_sakhi_clinic_doctor_schedules').update(payload).eq('id', r.id);
                        if (error) throw error;
                        updated++;
                    } else {
                        skipped++;
                    }
                    continue;
                }

                if (overwrite) {
                    const { error } = await supabase
                        .from('opdesk_sakhi_clinic_doctor_schedules')
                        .upsert([payload], { onConflict: 'doctor_id,day_of_week,start_time' });
                    if (error) throw error;
                    updated++;
                } else {
                    const { error } = await supabase.from('opdesk_sakhi_clinic_doctor_schedules').insert([payload]);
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
