import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanDate, cleanNumber, cleanText, isUuid, parsePagination, resolveClinicScope } from '../v2-excel.helper';

function toHHMM(val: string | null | undefined): string {
    const match = String(val || '').trim().match(/^(\d{1,2}):(\d{2})/);
    if (!match) return '';
    return `${match[1].padStart(2, '0')}:${match[2]}`;
}

function hhmmToMinutes(hhmm: string): number {
    const [h, m] = hhmm.split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
}

function minutesToHHMMSS(mins: number): string {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
}

function formatSlotLabel(hhmm: string): string {
    const [hStr, mStr] = hhmm.split(':');
    const h = Number(hStr);
    const suffix = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${mStr} ${suffix}`;
}

@Controller('api/v2/op-visits')
@UseGuards(V2AuthGuard)
export class V2OpVisitsController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    private async annotateScheduleConflicts(supabase: any, clinicIds: string[], rows: any[]): Promise<any[]> {
        const today = new Date().toISOString().slice(0, 10);
        const checkable = rows.filter(
            (r) =>
                r.doctor_id &&
                r.appointment_date &&
                String(r.appointment_date).slice(0, 10) >= today &&
                ['Scheduled', 'Arrived', 'Checked-In'].includes(String(r.status || '')),
        );

        if (checkable.length === 0) {
            return rows.map((r) => ({ ...r, schedule_conflict: false, conflict_reason: '' }));
        }

        const doctorIds = Array.from(new Set(checkable.map((r) => r.doctor_id)));
        const dates = Array.from(new Set(checkable.map((r) => String(r.appointment_date).slice(0, 10))));

        const [{ data: schedules }, { data: leaves }] = await Promise.all([
            supabase
                .from('opdesk_sakhi_clinic_doctor_schedules')
                .select('doctor_id, day_of_week, start_time, end_time')
                .in('clinic_id', clinicIds)
                .in('doctor_id', doctorIds)
                .eq('is_active', true),
            supabase
                .from('opdesk_sakhi_clinic_doctor_leaves')
                .select('doctor_id, leave_date, leave_type')
                .in('doctor_id', doctorIds)
                .in('leave_date', dates),
        ]);

        const schedByDocDay = new Map<string, Array<{ start: string; end: string }>>();
        for (const s of schedules || []) {
            const key = `${s.doctor_id}:${s.day_of_week}`;
            const list = schedByDocDay.get(key) || [];
            list.push({ start: toHHMM(s.start_time), end: toHHMM(s.end_time) });
            schedByDocDay.set(key, list);
        }

        const leaveSet = new Set<string>();
        for (const l of leaves || []) {
            if (!l.leave_type || String(l.leave_type).toLowerCase() === 'full_day' || String(l.leave_type).toLowerCase() === 'full day') {
                leaveSet.add(`${l.doctor_id}:${String(l.leave_date).slice(0, 10)}`);
            }
        }

        return rows.map((r) => {
            const apptDate = String(r.appointment_date || '').slice(0, 10);
            if (
                !r.doctor_id ||
                !apptDate ||
                apptDate < today ||
                !['Scheduled', 'Arrived', 'Checked-In'].includes(String(r.status || ''))
            ) {
                return { ...r, schedule_conflict: false, conflict_reason: '' };
            }

            if (leaveSet.has(`${r.doctor_id}:${apptDate}`)) {
                return { ...r, schedule_conflict: true, conflict_reason: 'Doctor on leave' };
            }

            const dow = new Date(`${apptDate}T00:00:00`).getDay();
            const shifts = schedByDocDay.get(`${r.doctor_id}:${dow}`) || [];
            const apptTime = toHHMM(r.start_time);
            const fits = shifts.some((s) => apptTime >= s.start && apptTime < s.end);

            return {
                ...r,
                schedule_conflict: !fits,
                conflict_reason: fits ? '' : 'Outside doctor shift — reschedule',
            };
        });
    }

    private async getNextDoctorToken(supabase: any, clinicId: string, apptDate: string, doctorId: string | null): Promise<number> {
        let query = supabase
            .from('opdesk_sakhi_clinic_appointments')
            .select('token_number')
            .eq('clinic_id', clinicId)
            .eq('appointment_date', apptDate)
            .not('token_number', 'is', null);

        if (doctorId) {
            query = query.eq('doctor_id', doctorId);
        }

        const { data } = await query;
        let maxToken = 0;
        for (const r of data || []) {
            const num = Number(String(r.token_number ?? '').replace(/\D+/g, ''));
            if (Number.isFinite(num) && num > maxToken) maxToken = num;
        }
        return maxToken + 1;
    }

    private async assertSlotAvailable(
        supabase: any,
        clinicId: string,
        doctorId: string | null,
        apptDate: string,
        startTime: string,
        status: string,
        excludeVisitId?: string,
    ) {
        if (!doctorId || ['Canceled', 'No Show'].includes(status)) return;
        const hhmm = toHHMM(startTime);
        if (!hhmm) return;

        const dow = new Date(`${apptDate}T00:00:00`).getDay();
        const [{ data: schedules }, { data: existing }] = await Promise.all([
            supabase
                .from('opdesk_sakhi_clinic_doctor_schedules')
                .select('start_time, end_time, slot_capacity')
                .eq('clinic_id', clinicId)
                .eq('doctor_id', doctorId)
                .eq('day_of_week', dow)
                .eq('is_active', true),
            supabase
                .from('opdesk_sakhi_clinic_appointments')
                .select('id, start_time')
                .eq('clinic_id', clinicId)
                .eq('doctor_id', doctorId)
                .eq('appointment_date', apptDate)
                .not('status', 'in', '("Canceled","No Show")'),
        ]);

        const matchingShift = (schedules || []).find(
            (s: any) => hhmm >= toHHMM(s.start_time) && hhmm < toHHMM(s.end_time),
        );
        const capacity = Math.max(1, Number(matchingShift?.slot_capacity) || 1);

        const conflicting = (existing || []).filter(
            (a: any) => a.id !== excludeVisitId && toHHMM(a.start_time) === hhmm,
        );

        if (conflicting.length >= capacity) {
            throw new HttpException(
                {
                    success: false,
                    error: `Slot ${hhmm} on ${apptDate} is already booked for this doctor.`,
                },
                HttpStatus.CONFLICT,
            );
        }
    }

    @Get()
    async list(
        @Req() req: any,
        @Query('page') pageStr = '1',
        @Query('limit') limitStr = '100',
        @Query('search') search?: string,
        @Query('conflicts_only') conflictsOnly?: string,
        @Query('doctor_id') doctorId?: string,
        @Query('type') visitType?: string,
        @Query('status') statusFilter?: string,
        @Query('from_date') fromDate?: string,
        @Query('to_date') toDate?: string,
    ) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, data: [], total: 0, page: 1, limit: 100, totalPages: 1, conflictCount: 0 };

        const { page, limit, from, to } = parsePagination(pageStr, limitStr, 100);
        const onlyConflicts = conflictsOnly === 'true';

        let query = supabase
            .from('opdesk_sakhi_clinic_appointments')
            .select('id, clinic_id, patient_id, doctor_id, appointment_date, start_time, patient_name_snapshot, patient_phone_snapshot, doctor_name_snapshot, type, status, visit_reason, token_number, created_at', { count: 'exact' })
            .in('clinic_id', clinicIds)
            .order('appointment_date', { ascending: false })
            .order('start_time', { ascending: false });

        if (onlyConflicts) {
            const today = new Date().toISOString().slice(0, 10);
            query = query.gte('appointment_date', today).in('status', ['Scheduled', 'Arrived', 'Checked-In']);
        }

        if (isUuid(doctorId)) {
            query = query.eq('doctor_id', doctorId);
        }
        if (visitType?.trim()) {
            query = query.eq('type', visitType.trim());
        }
        if (statusFilter?.trim()) {
            query = query.eq('status', statusFilter.trim());
        }
        const safeFrom = cleanDate(fromDate);
        if (safeFrom) {
            query = query.gte('appointment_date', safeFrom);
        }
        const safeTo = cleanDate(toDate);
        if (safeTo) {
            query = query.lte('appointment_date', safeTo);
        }

        if (search?.trim()) {
            const s = search.trim();
            query = query.or(`patient_name_snapshot.ilike.%${s}%,patient_phone_snapshot.ilike.%${s}%,doctor_name_snapshot.ilike.%${s}%`);
        }

        const { data, count, error } = onlyConflicts ? await query.limit(500) : await query.range(from, to);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const mapped = (data || []).map((r: any) => ({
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

        const annotated = await this.annotateScheduleConflicts(supabase, clinicIds, mapped);
        const rows = onlyConflicts ? annotated.filter((r) => r.schedule_conflict) : annotated;

        // Also compute total upcoming conflict count for the header pill
        let conflictCount = rows.filter((r) => r.schedule_conflict).length;
        if (!onlyConflicts) {
            const today = new Date().toISOString().slice(0, 10);
            const { data: upcoming } = await supabase
                .from('opdesk_sakhi_clinic_appointments')
                .select('id, doctor_id, appointment_date, start_time, status')
                .in('clinic_id', clinicIds)
                .gte('appointment_date', today)
                .in('status', ['Scheduled', 'Arrived', 'Checked-In'])
                .limit(500);
            if (upcoming && upcoming.length > 0) {
                const checked = await this.annotateScheduleConflicts(supabase, clinicIds, upcoming);
                conflictCount = checked.filter((r) => r.schedule_conflict).length;
            }
        }

        const total = onlyConflicts ? rows.length : (count ?? rows.length);
        return {
            success: true,
            data: onlyConflicts ? rows.slice(from, to + 1) : rows,
            total,
            page,
            limit,
            totalPages: Math.max(1, Math.ceil(total / limit)),
            conflictCount,
        };
    }

    @Get('available-slots')
    async getAvailableSlots(
        @Req() req: any,
        @Query('doctor_id') doctorId: string,
        @Query('date') dateStr: string,
    ) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, sessions: [], on_leave: false };

        if (!isUuid(doctorId)) {
            throw new HttpException({ success: false, error: 'Valid doctor_id is required' }, HttpStatus.BAD_REQUEST);
        }
        const date = cleanDate(dateStr);
        if (!date) {
            throw new HttpException({ success: false, error: 'Valid date (YYYY-MM-DD) is required' }, HttpStatus.BAD_REQUEST);
        }

        const dow = new Date(`${date}T00:00:00`).getDay();
        const [{ data: schedules }, { data: leaves }, { data: booked }] = await Promise.all([
            supabase
                .from('opdesk_sakhi_clinic_doctor_schedules')
                .select('id, session_name, start_time, end_time, slot_duration_minutes, slot_capacity, room_number')
                .in('clinic_id', clinicIds)
                .eq('doctor_id', doctorId)
                .eq('day_of_week', dow)
                .eq('is_active', true)
                .order('start_time', { ascending: true }),
            supabase
                .from('opdesk_sakhi_clinic_doctor_leaves')
                .select('leave_type, reason')
                .eq('doctor_id', doctorId)
                .eq('leave_date', date),
            supabase
                .from('opdesk_sakhi_clinic_appointments')
                .select('start_time, status')
                .in('clinic_id', clinicIds)
                .eq('doctor_id', doctorId)
                .eq('appointment_date', date)
                .not('status', 'in', '("Canceled","No Show")'),
        ]);

        const fullDayLeave = (leaves || []).find(
            (l: any) => !l.leave_type || String(l.leave_type).toLowerCase().includes('full'),
        );

        const bookedCounts = new Map<string, number>();
        for (const b of booked || []) {
            const hhmm = toHHMM(b.start_time);
            if (hhmm) bookedCounts.set(hhmm, (bookedCounts.get(hhmm) || 0) + 1);
        }

        const sessions = (schedules || []).map((s: any) => {
            const startMins = hhmmToMinutes(toHHMM(s.start_time));
            const endMins = hhmmToMinutes(toHHMM(s.end_time));
            const step = Math.max(5, Number(s.slot_duration_minutes) || 15);
            const capacity = Math.max(1, Number(s.slot_capacity) || 1);
            const slots: Array<{ time: string; label: string; available: boolean; bookedCount: number; capacity: number }> = [];

            for (let m = startMins; m + step <= endMins; m += step) {
                const time = minutesToHHMMSS(m);
                const hhmm = time.slice(0, 5);
                const count = bookedCounts.get(hhmm) || 0;
                slots.push({
                    time,
                    label: formatSlotLabel(hhmm),
                    available: !fullDayLeave && count < capacity,
                    bookedCount: count,
                    capacity,
                });
            }

            return {
                session_name: s.session_name || 'Session',
                room_number: s.room_number || null,
                start_time: s.start_time,
                end_time: s.end_time,
                slots,
            };
        });

        return {
            success: true,
            date,
            doctor_id: doctorId,
            on_leave: Boolean(fullDayLeave),
            leave_reason: fullDayLeave?.reason || '',
            sessions,
        };
    }

    @Get('doctors')
    async listAvailableDoctors(
        @Req() req: any,
        @Query('search') search?: string,
    ) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, data: [] };

        const { data: doctors, error } = await supabase
            .from('opdesk_sakhi_clinic_users')
            .select('id, first_name, last_name, email, specialization, clinic_id, is_active')
            .in('clinic_id', clinicIds)
            .ilike('role', '%doctor%')
            .order('first_name', { ascending: true });

        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const q = (search || '').trim().toLowerCase();
        const results = (doctors || [])
            .filter((d: any) => d.is_active !== false)
            .map((d: any) => ({
                id: d.id,
                name: [d.first_name, d.last_name].filter(Boolean).join(' ').trim() || d.email || '',
                specialization: d.specialization || '',
            }))
            .filter((d: any) => {
                if (!d.name) return false;
                if (!q) return true;
                return (
                    d.name.toLowerCase().includes(q) ||
                    d.specialization.toLowerCase().includes(q)
                );
            });

        return { success: true, data: results };
    }

    @Get('patients')
    async searchPatients(
        @Req() req: any,
        @Query('search') search?: string,
        @Query('limit') limitStr = '20',
    ) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, data: [] };

        const limit = Math.min(50, Math.max(1, Number(limitStr) || 20));
        let query = supabase
            .from('opdesk_sakhi_clinic_patients')
            .select('id, uhid, name, mobile, assigned_doctor_id')
            .in('clinic_id', clinicIds);

        const safeSearch = (search || '')
            .trim()
            .replace(/[(),%]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        if (safeSearch) {
            query = query
                .or(`name.ilike.%${safeSearch}%,mobile.ilike.%${safeSearch}%,uhid.ilike.%${safeSearch}%`)
                .order('name', { ascending: true });
        } else {
            query = query.order('created_at', { ascending: false });
        }

        const { data: patients, error } = await query.limit(limit);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const list = patients || [];
        if (list.length === 0) return { success: true, data: [] };

        const unresolvedPatientIds = list
            .filter((p: any) => !isUuid(p.assigned_doctor_id))
            .map((p: any) => p.id)
            .filter((pid: any) => isUuid(pid));

        const latestApptDoctorByPatient = new Map<string, { doctor_id: string | null; doctor_name: string }>();
        if (unresolvedPatientIds.length > 0) {
            const { data: appts } = await supabase
                .from('opdesk_sakhi_clinic_appointments')
                .select('patient_id, doctor_id, doctor_name_snapshot, appointment_date, start_time')
                .in('clinic_id', clinicIds)
                .in('patient_id', unresolvedPatientIds)
                .order('appointment_date', { ascending: false })
                .order('start_time', { ascending: false });

            for (const a of appts || []) {
                if (!a.patient_id || latestApptDoctorByPatient.has(a.patient_id)) continue;
                const docName = cleanText(a.doctor_name_snapshot) || '';
                const docId = isUuid(a.doctor_id) ? a.doctor_id : null;
                if (docName || docId) {
                    latestApptDoctorByPatient.set(a.patient_id, { doctor_id: docId, doctor_name: docName });
                }
            }
        }

        const doctorIdsToFetch = new Set<string>();
        for (const p of list) {
            if (isUuid(p.assigned_doctor_id)) {
                doctorIdsToFetch.add(p.assigned_doctor_id);
            } else {
                const apptDoc = latestApptDoctorByPatient.get(p.id);
                if (apptDoc?.doctor_id && !apptDoc.doctor_name) {
                    doctorIdsToFetch.add(apptDoc.doctor_id);
                }
            }
        }

        const doctorNameById = new Map<string, string>();
        if (doctorIdsToFetch.size > 0) {
            const { data: doctors } = await supabase
                .from('opdesk_sakhi_clinic_users')
                .select('id, first_name, last_name, email')
                .in('id', Array.from(doctorIdsToFetch));

            for (const d of doctors || []) {
                const fullName = [d.first_name, d.last_name].filter(Boolean).join(' ').trim() || d.email || '';
                if (fullName) doctorNameById.set(d.id, fullName);
            }
        }

        const results = list.map((p: any) => {
            let doctor_id: string | null = null;
            let doctor_name = '';

            if (isUuid(p.assigned_doctor_id)) {
                doctor_id = p.assigned_doctor_id;
                doctor_name = doctorNameById.get(p.assigned_doctor_id) || '';
            } else {
                const apptDoc = latestApptDoctorByPatient.get(p.id);
                if (apptDoc) {
                    doctor_id = apptDoc.doctor_id;
                    doctor_name = apptDoc.doctor_name || (apptDoc.doctor_id ? doctorNameById.get(apptDoc.doctor_id) || '' : '');
                }
            }

            return {
                id: p.id,
                uhid: p.uhid || '',
                name: p.name || '',
                mobile: p.mobile || '',
                doctor_id,
                doctor_name,
            };
        });

        return { success: true, data: results };
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const supabase = this.supabaseService.getClient();
        const { clinicId, clinicIds } = await resolveClinicScope(supabase, req.v2User);
        const targetClinicId = isUuid(body?.clinic_id) ? body.clinic_id : clinicId;
        if (!targetClinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const apptDate = cleanDate(body?.appointment_date) || new Date().toISOString().slice(0, 10);
        const startTime = cleanText(body?.start_time) || '09:00:00';
        const normalizedStart = startTime.length === 5 ? `${startTime}:00` : startTime;
        const doctorId = isUuid(body?.doctor_id) ? body.doctor_id : null;
        const status = cleanText(body?.status) || 'Scheduled';

        await this.assertSlotAvailable(supabase, targetClinicId, doctorId, apptDate, normalizedStart, status);

        let tokenNumber: number | null =
            body?.token_number !== undefined && body?.token_number !== '' && body?.token_number !== null
                ? cleanNumber(body.token_number, 0)
                : null;
        if (tokenNumber === null && status === 'Checked-In') {
            tokenNumber = await this.getNextDoctorToken(supabase, targetClinicId, apptDate, doctorId);
        }

        const payload = {
            clinic_id: targetClinicId,
            patient_id: isUuid(body?.patient_id) ? body.patient_id : null,
            doctor_id: doctorId,
            appointment_date: apptDate,
            start_time: normalizedStart,
            patient_name_snapshot: cleanText(body?.patient_name) || 'Walk-in Patient',
            patient_phone_snapshot: cleanText(body?.patient_phone) || '',
            doctor_name_snapshot: cleanText(body?.doctor_name) || '',
            type: cleanText(body?.type) || 'Consultation',
            status,
            visit_reason: cleanText(body?.visit_reason) || 'Consultation',
            token_number: tokenNumber,
        };

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_appointments').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const mapped = {
            ...data,
            patient_name: data.patient_name_snapshot || '',
            patient_phone: data.patient_phone_snapshot || '',
            doctor_name: data.doctor_name_snapshot || '',
        };
        const [annotated] = await this.annotateScheduleConflicts(supabase, clinicIds, [mapped]);
        return { success: true, data: annotated };
    }

    @Patch(':id')
    async update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid op-visit id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);

        const { data: current } = await supabase
            .from('opdesk_sakhi_clinic_appointments')
            .select('clinic_id, appointment_date, start_time, doctor_id, status, token_number')
            .eq('id', id)
            .single();

        const patch: Record<string, any> = {};

        if (body.appointment_date !== undefined) patch.appointment_date = cleanDate(body.appointment_date);
        if (body.start_time !== undefined) {
            const st = cleanText(body.start_time);
            patch.start_time = st && st.length === 5 ? `${st}:00` : st;
        }
        if (body.patient_id !== undefined) {
            patch.patient_id = body.patient_id === null || body.patient_id === '' ? null : isUuid(body.patient_id) ? body.patient_id : null;
        }
        if (body.doctor_id !== undefined) {
            patch.doctor_id = body.doctor_id === null || body.doctor_id === '' ? null : isUuid(body.doctor_id) ? body.doctor_id : null;
        }
        if (body.patient_name !== undefined) patch.patient_name_snapshot = cleanText(body.patient_name);
        if (body.patient_phone !== undefined) patch.patient_phone_snapshot = cleanText(body.patient_phone);
        if (body.doctor_name !== undefined) patch.doctor_name_snapshot = cleanText(body.doctor_name);
        if (body.type !== undefined) patch.type = cleanText(body.type);
        if (body.status !== undefined) patch.status = cleanText(body.status);
        if (body.visit_reason !== undefined) patch.visit_reason = cleanText(body.visit_reason);
        if (body.token_number !== undefined) patch.token_number = body.token_number === '' || body.token_number === null ? null : cleanNumber(body.token_number, 0);

        if (
            current?.clinic_id &&
            (patch.appointment_date !== undefined || patch.start_time !== undefined || patch.doctor_id !== undefined || patch.status !== undefined)
        ) {
            await this.assertSlotAvailable(
                supabase,
                current.clinic_id,
                patch.doctor_id !== undefined ? patch.doctor_id : current.doctor_id,
                patch.appointment_date ?? current.appointment_date,
                patch.start_time ?? current.start_time,
                patch.status ?? current.status,
                id,
            );
        }

        if (patch.status === 'Checked-In' && patch.token_number === undefined && !current?.token_number && current?.clinic_id) {
            const targetDate = patch.appointment_date || current.appointment_date || new Date().toISOString().slice(0, 10);
            const targetDoctor = patch.doctor_id !== undefined ? patch.doctor_id : current.doctor_id;
            patch.token_number = await this.getNextDoctorToken(supabase, current.clinic_id, targetDate, targetDoctor || null);
        }

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_appointments').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const mapped = {
            ...data,
            patient_name: data.patient_name_snapshot || '',
            patient_phone: data.patient_phone_snapshot || '',
            doctor_name: data.doctor_name_snapshot || '',
        };
        const [annotated] = await this.annotateScheduleConflicts(supabase, clinicIds, [mapped]);
        return { success: true, data: annotated };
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
