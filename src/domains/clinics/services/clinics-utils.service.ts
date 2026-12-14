import { Injectable } from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';

@Injectable()
export class ClinicsUtilsService {
    private readonly uhidMutexByYear = new Map<number, Promise<void>>();
    private readonly highWaterByClient = new WeakMap<object, Map<number, number>>();

    isUuid(value: string): boolean {
        return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value);
    }

    sanitizePayload<T extends Record<string, any>>(payload: T): T {
        const sanitized = { ...payload } as Record<string, any>;
        Object.keys(sanitized).forEach((key) => {
            if (sanitized[key] === undefined) {
                delete sanitized[key];
            }
        });
        return sanitized as T;
    }

    toValue(val: any): any {
        if (val === undefined || val === null) return undefined;
        if (typeof val === 'string' && val.trim() === '') return undefined;
        return val;
    }

    formatUhid(seq: number, year = new Date().getFullYear()): string {
        return `JAN-${year}-${String(seq).padStart(3, '0')}`;
    }

    isUhidUniqueViolation(error: any): boolean {
        if (error?.code !== '23505') return false;
        const msg = `${error?.message || ''} ${error?.details || ''} ${error?.constraint || ''}`.toLowerCase();
        return msg.includes('uhid');
    }

    private async withYearLock<T>(year: number, fn: () => Promise<T>): Promise<T> {
        const prev = this.uhidMutexByYear.get(year) ?? Promise.resolve();
        let release!: () => void;
        const next = new Promise<void>((resolve) => {
            release = resolve;
        });
        const chained = prev.then(() => next);
        this.uhidMutexByYear.set(year, chained);
        await prev;
        try {
            return await fn();
        } finally {
            release();
            if (this.uhidMutexByYear.get(year) === chained) {
                this.uhidMutexByYear.delete(year);
            }
        }
    }

    async generateUhid(supabase: SupabaseClient): Promise<string> {
        const [uhid] = await this.allocateUhidBatch(supabase, 1);
        return uhid;
    }

    async allocateUhidBatch(supabase: SupabaseClient, count: number, year = new Date().getFullYear()): Promise<string[]> {
        if (count <= 0) return [];
        return this.withYearLock(year, async () => {
            const dbNext = await this.scanMaxUhidSequence(supabase, year) + 1;
            let clientMap = this.highWaterByClient.get(supabase as unknown as object);
            if (!clientMap) {
                clientMap = new Map<number, number>();
                this.highWaterByClient.set(supabase as unknown as object, clientMap);
            }
            const prevHigh = clientMap.get(year) ?? 0;
            const startSeq = Math.max(dbNext, prevHigh + 1);
            const endSeq = startSeq + count - 1;
            clientMap.set(year, endSeq);

            const result: string[] = [];
            for (let s = startSeq; s <= endSeq; s++) {
                result.push(this.formatUhid(s, year));
            }
            return result;
        });
    }

    async getNextUhidSequence(supabase: SupabaseClient): Promise<number> {
        const year = new Date().getFullYear();
        return (await this.scanMaxUhidSequence(supabase, year)) + 1;
    }

    private async scanMaxUhidSequence(supabase: SupabaseClient, year: number): Promise<number> {
        const pageSize = 1000;
        let from = 0;
        let maxSequence = 0;

        while (true) {
            const { data, error } = await supabase
                .from('opdesk_sakhi_clinic_patients')
                .select('uhid')
                .ilike('uhid', `JAN-${year}-%`)
                .range(from, from + pageSize - 1);

            if (error) throw error;
            if (!data || data.length === 0) break;

            for (const row of data) {
                if (row.uhid) {
                    const parts = row.uhid.split('-');
                    if (parts.length === 3) {
                        const seq = parseInt(parts[2], 10);
                        if (!isNaN(seq) && seq > maxSequence) {
                            maxSequence = seq;
                        }
                    }
                }
            }

            if (data.length < pageSize) break;
            from += pageSize;
        }

        return maxSequence;
    }

    async backfillPatientSnapshot(supabase: SupabaseClient, appointmentId: string): Promise<void> {
        const { data: appointment, error: appointmentError } = await supabase
            .from('opdesk_sakhi_clinic_appointments')
            .select('id, patient_id, patient_name_snapshot, patient_phone_snapshot, patient_dob_snapshot')
            .eq('id', appointmentId)
            .single();

        if (appointmentError) {
            if (appointmentError.code === 'PGRST116') return;
            throw appointmentError;
        }

        if (!appointment?.patient_id) return;

        const hasSnapshots =
            appointment.patient_name_snapshot &&
            appointment.patient_phone_snapshot &&
            appointment.patient_dob_snapshot;

        if (hasSnapshots) return;

        const { data: patient, error: patientError } = await supabase
            .from('opdesk_sakhi_clinic_patients')
            .select('name, mobile, dob')
            .eq('id', appointment.patient_id)
            .single();

        if (patientError) {
            if (patientError.code === 'PGRST116') return;
            throw patientError;
        }

        if (!patient) return;

        const updates = this.sanitizePayload({
            patient_name_snapshot: appointment.patient_name_snapshot || patient.name,
            patient_phone_snapshot: appointment.patient_phone_snapshot || patient.mobile,
            patient_dob_snapshot: appointment.patient_dob_snapshot || patient.dob,
        });

        if (!Object.keys(updates).length) return;

        await supabase.from('opdesk_sakhi_clinic_appointments').update(updates).eq('id', appointmentId);
    }

    normalizeTime(timeStr?: string): string {
        if (!timeStr) return '';
        const parts = timeStr.trim().split(':');
        const h = parts[0]?.padStart(2, '0') || '00';
        const m = parts[1]?.padStart(2, '0') || '00';
        return `${h}:${m}`;
    }

    async checkGlobalDoctorAvailability(
        supabase: SupabaseClient,
        doctorId: string,
        appointmentDate: string,
        startTime: string,
        endTime: string,
        excludeAppointmentId?: string
    ): Promise<{ isAvailable: boolean; conflictClinicId?: string; reason?: string }> {
        const normStart = this.normalizeTime(startTime);
        const normEnd = this.normalizeTime(endTime);

        // 0. Check doctor leaves
        const { data: leaves, error: leavesError } = await supabase
            .from('opdesk_sakhi_clinic_doctor_leaves')
            .select('*')
            .eq('doctor_id', doctorId)
            .eq('leave_date', appointmentDate);
        if (leavesError) throw leavesError;
        if (leaves && leaves.length > 0) {
            return { isAvailable: false, reason: 'Doctor is on leave on this date.' };
        }

        // 0.5 Check weekly schedule
        const dateObj = new Date(appointmentDate);
        const dayOfWeek = dateObj.getDay();
        const { data: schedules, error: schedulesError } = await supabase
            .from('opdesk_sakhi_clinic_doctor_schedules')
            .select('*')
            .eq('doctor_id', doctorId)
            .eq('day_of_week', dayOfWeek)
            .eq('is_active', true);
        if (schedulesError) throw schedulesError;
        
        if (!schedules || schedules.length === 0) {
            return { isAvailable: false, reason: 'Doctor does not work on this day.' };
        }

        const isWithinSchedule = schedules.some(schedule => {
            const schedStart = this.normalizeTime(schedule.start_time);
            const schedEnd = this.normalizeTime(schedule.end_time);
            return normStart >= schedStart && normEnd <= schedEnd;
        });

        if (!isWithinSchedule) {
             return { isAvailable: false, reason: "Requested time is outside the doctor's working hours." };
        }

        // 1. Check if doctor availability slots exist for this date
        const { data: slots, error: slotsError } = await supabase
            .from('opdesk_sakhi_clinic_availability_slots')
            .select('*')
            .eq('doctor_id', doctorId)
            .eq('slot_date', appointmentDate);
        
        if (slotsError) throw slotsError;

        let maxCapacity = 1;

        if (slots && slots.length > 0) {
            // Find slot(s) that match or cover the requested appointment time
            const matchingSlots = slots.filter(s => {
                const sStart = this.normalizeTime(s.start_time);
                const sEnd = this.normalizeTime(s.end_time);
                return sStart < normEnd && sEnd > normStart;
            });

            if (matchingSlots.length === 0) {
                return { isAvailable: false, reason: 'Doctor is not scheduled to work at this specific time.' };
            }

            // Effective capacity is the minimum capacity of all overlapping slots (typically 1)
            maxCapacity = Math.min(...matchingSlots.map(s => s.capacity || 1));
        }

        // 2. Check overlapping appointments to ensure we haven't exceeded capacity
        let query = supabase
            .from('opdesk_sakhi_clinic_appointments')
            .select('id, clinic_id, start_time, end_time')
            .eq('doctor_id', doctorId)
            .eq('appointment_date', appointmentDate)
            .not('status', 'in', '("Canceled","No Show")');

        if (excludeAppointmentId) {
            query = query.neq('id', excludeAppointmentId);
        }

        const { data: existingAppts, error } = await query;
        if (error) throw error;

        if (existingAppts && existingAppts.length > 0) {
            let overlappingCount = 0;
            let conflictClinicId: string | undefined = undefined;
            
            for (const appt of existingAppts) {
                const apptStart = this.normalizeTime(appt.start_time);
                const apptEnd = this.normalizeTime(appt.end_time);

                // If the appointment overlaps with our requested time
                if (normStart < apptEnd && normEnd > apptStart) {
                    overlappingCount++;
                    conflictClinicId = appt.clinic_id;
                }
            }

            if (overlappingCount >= maxCapacity) {
                return { isAvailable: false, conflictClinicId, reason: 'Maximum patient capacity reached for this time slot.' };
            }
        }

        return { isAvailable: true };
    }

    async incrementSlotBooking(supabase: SupabaseClient, doctorId: string, date: string, startTime: string): Promise<void> {
        const normStartTime = this.normalizeTime(startTime);
        const { data: slots } = await supabase
            .from('opdesk_sakhi_clinic_availability_slots')
            .select('id, booked_count, start_time, end_time')
            .eq('doctor_id', doctorId)
            .eq('slot_date', date);
            
        const matchingSlot = slots?.find(s => {
            const sStart = this.normalizeTime(s.start_time);
            const sEnd = this.normalizeTime(s.end_time);
            return sStart <= normStartTime && sEnd > normStartTime;
        });

        if (matchingSlot) {
            await supabase
                .from('opdesk_sakhi_clinic_availability_slots')
                .update({ booked_count: (matchingSlot.booked_count || 0) + 1 })
                .eq('id', matchingSlot.id);
        }
    }

    async decrementSlotBooking(supabase: SupabaseClient, doctorId: string, date: string, startTime: string): Promise<void> {
        const normStartTime = this.normalizeTime(startTime);
        const { data: slots } = await supabase
            .from('opdesk_sakhi_clinic_availability_slots')
            .select('id, booked_count, start_time, end_time')
            .eq('doctor_id', doctorId)
            .eq('slot_date', date);
            
        const matchingSlot = slots?.find(s => {
            const sStart = this.normalizeTime(s.start_time);
            const sEnd = this.normalizeTime(s.end_time);
            return sStart <= normStartTime && sEnd > normStartTime;
        });

        if (matchingSlot && matchingSlot.booked_count > 0) {
            await supabase
                .from('opdesk_sakhi_clinic_availability_slots')
                .update({ booked_count: matchingSlot.booked_count - 1 })
                .eq('id', matchingSlot.id);
        }
    }
}
