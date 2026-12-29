import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanNumber, cleanText, isUuid, resolveClinicScope } from '../v2-excel.helper';

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function toHHMM(val: string | null | undefined, fallback = '09:00'): string {
    const raw = String(val || '').trim();
    const match = raw.match(/^(\d{1,2}):(\d{2})/);
    if (!match) return fallback;
    const hh = match[1].padStart(2, '0');
    const mm = match[2];
    return `${hh}:${mm}`;
}

function toHHMMSS(val: string | null | undefined, fallback = '09:00:00'): string {
    const hhmm = toHHMM(val, fallback.slice(0, 5));
    return `${hhmm}:00`;
}

@Controller('api/v2/doctors')
@UseGuards(V2AuthGuard)
export class V2DoctorsController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    private async assertNoOverlap(
        supabase: any,
        doctorId: string,
        doctorName: string,
        dayOfWeek: number,
        startHHMM: string,
        endHHMM: string,
        excludeId?: string,
    ) {
        if (startHHMM >= endHHMM) {
            throw new HttpException(
                { success: false, error: `End time (${endHHMM}) must be after start time (${startHHMM})` },
                HttpStatus.BAD_REQUEST,
            );
        }

        let query = supabase
            .from('opdesk_sakhi_clinic_doctor_schedules')
            .select('id, session_name, start_time, end_time')
            .eq('doctor_id', doctorId)
            .eq('day_of_week', dayOfWeek)
            .eq('is_active', true);

        if (excludeId) {
            query = query.neq('id', excludeId);
        }

        const { data: existing } = await query;
        const conflict = (existing || []).find((s: any) => {
            const exStart = toHHMM(s.start_time);
            const exEnd = toHHMM(s.end_time);
            return startHHMM < exEnd && endHHMM > exStart;
        });

        if (conflict) {
            const dayLabel = DAY_NAMES[dayOfWeek] ?? `Day ${dayOfWeek}`;
            throw new HttpException(
                {
                    success: false,
                    error: `Schedule overlap: ${doctorName || 'Doctor'} already has "${conflict.session_name || 'Session'}" (${toHHMM(conflict.start_time)}–${toHHMM(conflict.end_time)}) on ${dayLabel}.`,
                },
                HttpStatus.CONFLICT,
            );
        }
    }

    private async countImpactedAppointments(supabase: any, clinicIds: string[], doctorId: string): Promise<number> {
        const today = new Date().toISOString().slice(0, 10);
        const [{ data: appts }, { data: activeSchedules }] = await Promise.all([
            supabase
                .from('opdesk_sakhi_clinic_appointments')
                .select('id, appointment_date, start_time')
                .in('clinic_id', clinicIds)
                .eq('doctor_id', doctorId)
                .in('status', ['Scheduled', 'Arrived', 'Checked-In'])
                .gte('appointment_date', today),
            supabase
                .from('opdesk_sakhi_clinic_doctor_schedules')
                .select('day_of_week, start_time, end_time')
                .in('clinic_id', clinicIds)
                .eq('doctor_id', doctorId)
                .eq('is_active', true),
        ]);

        if (!appts || appts.length === 0) return 0;

        let impacted = 0;
        for (const a of appts) {
            if (!a.appointment_date || !a.start_time) continue;
            const dow = new Date(`${String(a.appointment_date).slice(0, 10)}T00:00:00`).getDay();
            const apptTime = toHHMM(a.start_time);
            const fits = (activeSchedules || []).some(
                (s: any) => Number(s.day_of_week) === dow && apptTime >= toHHMM(s.start_time) && apptTime < toHHMM(s.end_time),
            );
            if (!fits) impacted++;
        }
        return impacted;
    }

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
        const { clinicId, clinicIds } = await resolveClinicScope(supabase, req.v2User);
        const targetClinicId = isUuid(body?.clinic_id) ? body.clinic_id : clinicId;
        if (!targetClinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        let doctorId = isUuid(body?.doctor_id) ? body.doctor_id : null;
        let resolvedDoctorName = cleanText(body?.doctor_name) || '';
        if (!doctorId && resolvedDoctorName) {
            const { data: doctors } = await supabase
                .from('opdesk_sakhi_clinic_users')
                .select('id, first_name, last_name, email')
                .in('clinic_id', clinicIds);
            const target = resolvedDoctorName.toLowerCase();
            for (const d of doctors || []) {
                const full = [d.first_name, d.last_name].filter(Boolean).join(' ').trim();
                if (full.toLowerCase() === target || String(d.email || '').toLowerCase() === target) {
                    doctorId = d.id;
                    resolvedDoctorName = full || d.email;
                    break;
                }
            }
        }

        if (!doctorId) {
            throw new HttpException({ success: false, error: 'Valid doctor_name is required' }, HttpStatus.BAD_REQUEST);
        }

        const dayOfWeek = Math.min(6, Math.max(0, cleanNumber(body.day_of_week, 1)));
        const startHHMMSS = toHHMMSS(body.start_time, '09:00:00');
        const endHHMMSS = toHHMMSS(body.end_time, '13:00:00');
        const isActive = body.is_active !== false;

        if (isActive) {
            await this.assertNoOverlap(supabase, doctorId, resolvedDoctorName, dayOfWeek, startHHMMSS.slice(0, 5), endHHMMSS.slice(0, 5));
        }

        const payload = {
            clinic_id: targetClinicId,
            doctor_id: doctorId,
            day_of_week: dayOfWeek,
            session_name: cleanText(body.session_name) || 'General Session',
            start_time: startHHMMSS,
            end_time: endHHMMSS,
            slot_duration_minutes: Math.max(5, cleanNumber(body.slot_duration_minutes, 15)),
            slot_capacity: Math.max(1, cleanNumber(body.slot_capacity, 1)),
            room_number: cleanText(body.room_number),
            is_active: isActive,
        };

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_doctor_schedules').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data: { ...data, doctor_name: resolvedDoctorName } };
    }

    @Post('plan')
    async savePlan(
        @Req() req: any,
        @Body()
        body: {
            doctor_id?: string;
            doctor_name?: string;
            days: number[];
            sessions: Array<{
                session_name?: string;
                start_time: string;
                end_time: string;
                slot_duration_minutes?: number;
                room_number?: string;
            }>;
            replace_existing?: boolean;
        },
    ) {
        const supabase = this.supabaseService.getClient();
        const { clinicId, clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (!clinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        let doctorId = isUuid(body?.doctor_id) ? body.doctor_id : null;
        let resolvedDoctorName = cleanText(body?.doctor_name) || '';
        const { data: doctors } = await supabase
            .from('opdesk_sakhi_clinic_users')
            .select('id, first_name, last_name, email')
            .in('clinic_id', clinicIds);

        if (doctorId) {
            const matched = (doctors || []).find((d: any) => d.id === doctorId);
            if (matched) resolvedDoctorName = [matched.first_name, matched.last_name].filter(Boolean).join(' ').trim() || matched.email;
        } else if (resolvedDoctorName) {
            const target = resolvedDoctorName.toLowerCase();
            const matched = (doctors || []).find((d: any) => {
                const full = [d.first_name, d.last_name].filter(Boolean).join(' ').trim();
                return full.toLowerCase() === target || String(d.email || '').toLowerCase() === target;
            });
            if (matched) {
                doctorId = matched.id;
                resolvedDoctorName = [matched.first_name, matched.last_name].filter(Boolean).join(' ').trim() || matched.email;
            }
        }

        if (!doctorId) throw new HttpException({ success: false, error: 'Valid doctor is required' }, HttpStatus.BAD_REQUEST);

        const days = Array.from(new Set((Array.isArray(body?.days) ? body.days : []).map((d) => Math.min(6, Math.max(0, Number(d))))));
        const sessions = Array.isArray(body?.sessions) ? body.sessions : [];
        if (days.length === 0) throw new HttpException({ success: false, error: 'Select at least one day' }, HttpStatus.BAD_REQUEST);
        if (sessions.length === 0) throw new HttpException({ success: false, error: 'Add at least one session' }, HttpStatus.BAD_REQUEST);

        const normalizedSessions = sessions.map((s) => {
            const startHHMM = toHHMM(s.start_time, '');
            const endHHMM = toHHMM(s.end_time, '');
            if (!startHHMM || !endHHMM || startHHMM >= endHHMM) {
                throw new HttpException(
                    { success: false, error: `Invalid session times for "${s.session_name || 'Session'}": end time must be after start time.` },
                    HttpStatus.BAD_REQUEST,
                );
            }
            return {
                session_name: cleanText(s.session_name) || 'General Session',
                startHHMM,
                endHHMM,
                start_time: `${startHHMM}:00`,
                end_time: `${endHHMM}:00`,
                slot_duration_minutes: Math.max(5, cleanNumber(s.slot_duration_minutes, 15)),
                room_number: cleanText(s.room_number),
            };
        });

        // Check self-overlap among submitted sessions
        for (let i = 0; i < normalizedSessions.length; i++) {
            for (let j = i + 1; j < normalizedSessions.length; j++) {
                const a = normalizedSessions[i];
                const b = normalizedSessions[j];
                if (a.startHHMM < b.endHHMM && a.endHHMM > b.startHHMM) {
                    throw new HttpException(
                        {
                            success: false,
                            error: `Submitted sessions overlap: "${a.session_name}" (${a.startHHMM}–${a.endHHMM}) overlaps "${b.session_name}" (${b.startHHMM}–${b.endHHMM}).`,
                        },
                        HttpStatus.CONFLICT,
                    );
                }
            }
        }

        const replaceExisting = Boolean(body?.replace_existing);
        if (replaceExisting) {
            await supabase
                .from('opdesk_sakhi_clinic_doctor_schedules')
                .delete()
                .eq('clinic_id', clinicId)
                .eq('doctor_id', doctorId)
                .in('day_of_week', days);
        } else {
            for (const day of days) {
                for (const s of normalizedSessions) {
                    await this.assertNoOverlap(supabase, doctorId, resolvedDoctorName, day, s.startHHMM, s.endHHMM);
                }
            }
        }

        const payload = days.flatMap((day) =>
            normalizedSessions.map((s) => ({
                clinic_id: clinicId,
                doctor_id: doctorId,
                day_of_week: day,
                session_name: s.session_name,
                start_time: s.start_time,
                end_time: s.end_time,
                slot_duration_minutes: s.slot_duration_minutes,
                slot_capacity: 1,
                room_number: s.room_number,
                is_active: true,
            })),
        );

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_doctor_schedules').insert(payload).select();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const impactedCount = await this.countImpactedAppointments(supabase, clinicIds, doctorId);
        return {
            success: true,
            data: (data || []).map((r: any) => ({ ...r, doctor_name: resolvedDoctorName })),
            created: (data || []).length,
            impactedCount,
        };
    }

    @Patch(':id')
    async update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid schedule id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);

        const { data: current } = await supabase
            .from('opdesk_sakhi_clinic_doctor_schedules')
            .select('*')
            .eq('id', id)
            .single();
        if (!current) throw new HttpException({ success: false, error: 'Schedule not found' }, HttpStatus.NOT_FOUND);

        const patch: Record<string, any> = { updated_at: new Date().toISOString() };

        if (body.day_of_week !== undefined) patch.day_of_week = Math.min(6, Math.max(0, cleanNumber(body.day_of_week, 1)));
        if (body.session_name !== undefined) patch.session_name = cleanText(body.session_name) || 'General Session';
        if (body.start_time !== undefined) patch.start_time = toHHMMSS(body.start_time, current.start_time);
        if (body.end_time !== undefined) patch.end_time = toHHMMSS(body.end_time, current.end_time);
        if (body.slot_duration_minutes !== undefined) patch.slot_duration_minutes = Math.max(5, cleanNumber(body.slot_duration_minutes, 15));
        if (body.room_number !== undefined) patch.room_number = cleanText(body.room_number);
        if (body.is_active !== undefined) patch.is_active = Boolean(body.is_active);

        const nextDay = patch.day_of_week ?? current.day_of_week;
        const nextStart = toHHMM(patch.start_time ?? current.start_time);
        const nextEnd = toHHMM(patch.end_time ?? current.end_time);
        const nextActive = patch.is_active ?? current.is_active;

        if (nextActive) {
            await this.assertNoOverlap(supabase, current.doctor_id, '', nextDay, nextStart, nextEnd, id);
        }

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_doctor_schedules').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const impactedCount = await this.countImpactedAppointments(supabase, clinicIds, current.doctor_id);
        return { success: true, data, impactedCount };
    }

    @Delete(':id')
    async remove(@Req() req: any, @Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid schedule id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);

        const { data: current } = await supabase
            .from('opdesk_sakhi_clinic_doctor_schedules')
            .select('doctor_id')
            .eq('id', id)
            .single();

        const { error } = await supabase.from('opdesk_sakhi_clinic_doctor_schedules').delete().eq('id', id);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const impactedCount = current?.doctor_id ? await this.countImpactedAppointments(supabase, clinicIds, current.doctor_id) : 0;
        return { success: true, impactedCount };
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
