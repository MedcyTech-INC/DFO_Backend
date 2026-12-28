import { Controller, Get, Post, Patch, Param, Query, Body, Logger, HttpException, HttpStatus, UseGuards } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import * as bcrypt from 'bcrypt';
import { DFO_EVENTS } from '../../../infrastructure/events/event-constants';
import { AppointmentEvent, PatientEvent, LeadEvent } from '../../../infrastructure/events/event-payloads';
import { ClinicsSupabaseService } from '../services/clinics-supabase.service';
import { ClinicsUtilsService } from '../services/clinics-utils.service';
import { ClinicsEncryptionService } from '../services/clinics-encryption.service';
import { TenantContext } from '../../../infrastructure/context/tenant.context';
import { ClinicsAuthGuard } from '../guards/clinics-auth.guard';
import { isValidPhoneNumber, formatPhoneNumber } from '../../../common/validators/phone.validator';

@Controller('api/v1/clinics/appointments')
@UseGuards(ClinicsAuthGuard)
export class AppointmentsController {
    private readonly logger = new Logger(AppointmentsController.name);
    private readonly allowedTypes = ['Consultation', 'Follow-up', 'Procedure', 'Emergency', 'Scan', 'Surgery', 'Camp'];
    private readonly allowedStatuses = ['Scheduled', 'Arrived', 'Checked-In', 'In-Consultation', 'Completed', 'Canceled', 'Expected'];

    constructor(
        private readonly supabaseService: ClinicsSupabaseService,
        private readonly utils: ClinicsUtilsService,
        private readonly encryption: ClinicsEncryptionService,
        @InjectQueue('dfo_events_queue') private readonly eventsQueue: Queue,
    ) {}

    private async emitEventSafe(eventName: string, payload: any) {
        try {
            await this.eventsQueue.add(eventName, payload, {
                attempts: 5,
                backoff: { type: 'exponential', delay: 1000 },
            });
        } catch (err: any) {
            this.logger.warn(`Failed to enqueue ${eventName}: ${err?.message || err}`);
        }
    }

    @Get()
    async list(
        @Query('page') page = '1',
        @Query('limit') limit = '20',
        @Query('date') date?: string,
        @Query('status') status?: string,
        @Query('patient_id') patientId?: string,
        @Query('doctor_id') doctorId?: string,
        @Query('start_date') startDate?: string,
        @Query('end_date') endDate?: string,
        @Query('today_only') todayOnly?: string,
        @Query('scope') scope?: string
    ) {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id && !TenantContext.isOrgAdmin()) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();

        try {
            const { ids: orgIds, branchMap } = await this.utils.getOrgClinicScope(supabase);
            let allowedClinicIds: string[] = clinic_id ? [clinic_id] : [];
            if (scope === 'org' && TenantContext.isOrgAdmin() && orgIds.length > 0) {
                allowedClinicIds = orgIds;
            }

            const pageNum = parseInt(page, 10);
            const limitNum = parseInt(limit, 10);
            const start = (pageNum - 1) * limitNum;
            const end = start + limitNum - 1;

            let query = supabase.from('opdesk_sakhi_clinic_appointments')
                .select(`id, clinic_id, patient_id, lead_id, doctor_id, appointment_date, start_time, end_time, type, status, queue_status, token_number, visit_reason, resource_id, patient_name_snapshot, sex_snapshot, doctor_name_snapshot, patient_phone_snapshot, patient_dob_snapshot, patient_age_snapshot, cancellation_reason, cancelled_at, created_at, doctor:opdesk_sakhi_clinic_users!doctor_id(first_name, last_name), patient:opdesk_sakhi_clinic_patients!patient_id(name)`, { count: 'exact' });

            if (allowedClinicIds.length === 1) {
                query = query.eq('clinic_id', allowedClinicIds[0]);
            } else if (allowedClinicIds.length > 1) {
                query = query.in('clinic_id', allowedClinicIds);
            }

            if (todayOnly === 'true' && !date && !startDate && !endDate) {
                const now = new Date();
                const todayStr = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().split('T')[0];
                query = query.eq('appointment_date', todayStr);
            } else {
                if (date) query = query.eq('appointment_date', date);
                if (startDate) query = query.gte('appointment_date', startDate);
                if (endDate) query = query.lte('appointment_date', endDate);
            }

            if (status) {
                if (status.includes(',')) {
                    const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
                    query = query.in('status', statuses);
                } else {
                    query = query.eq('status', status);
                }
            }

            if (patientId && this.utils.isUuid(patientId)) query = query.eq('patient_id', patientId);
            if (doctorId && this.utils.isUuid(doctorId)) query = query.eq('doctor_id', doctorId);

            const { data, count, error } = await query.order('appointment_date', { ascending: false }).order('start_time', { ascending: false }).range(start, end);
            if (error) throw error;

            const enriched = (data || []).map((row: any) => ({
                ...row,
                branch_code: branchMap[row.clinic_id]?.branch_code || null,
                branch_name: branchMap[row.clinic_id]?.name || null,
            }));

            return { success: true, data: enriched, meta: { page: pageNum, limit: limitNum, total: count || 0 } };
        } catch (error: any) {
            this.logger.error('GET /api/v1/clinics/appointments', error);
            throw new HttpException({ success: false, error: 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Get('doctors')
    async getDoctors() {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();

        try {
            const { data, error } = await supabase
                .from('opdesk_sakhi_clinic_users')
                .select('id, first_name, last_name, specialization, role')
                .eq('clinic_id', clinic_id)
                .in('role', ['Doctor', 'Superadmin', 'Admin'])
                .order('first_name');
            if (error) throw error;
            
            const mappedData = (data || []).map(d => ({
                ...d,
                name: `${d.first_name || ''} ${d.last_name || ''}`.trim()
            }));
            
            return { success: true, data: mappedData };
        } catch (error: any) {
            this.logger.error('GET /api/v1/clinics/appointments/doctors', error);
            throw new HttpException({ success: false, error: 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post()
    async create(@Body() body: any) {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();

        // Note: The system assumes all clinics operate strictly in Indian Standard Time (IST).
        // Time strings (e.g., '09:00') and dates (e.g., '2023-10-15') are processed without UTC conversion.
        try {
            let patient_id = body.patient_id;
            let lead_id = body.lead_id;
            let appointment_date = body.appointment_date;
            let start_time = body.start_time;
            let end_time = body.end_time;

            if (patient_id) lead_id = null; // Strip lead_id if patient is present to prevent bypass

            const istNow = new Date(Date.now() + 330 * 60000);
            const istDateStr = istNow.toISOString().split('T')[0];
            const istTimeStr = istNow.toISOString().split('T')[1].slice(0, 5);

            if (appointment_date) {
                if (isNaN(new Date(appointment_date).getTime())) throw new HttpException({ success: false, error: 'Invalid appointment_date' }, HttpStatus.BAD_REQUEST);
                if (appointment_date < istDateStr) {
                    throw new HttpException({ success: false, error: 'appointment_date cannot be in the past' }, HttpStatus.BAD_REQUEST);
                }
            } else {
                appointment_date = istDateStr;
            }

            if (start_time && !/^([01]\d|2[0-3]):?([0-5]\d)$/.test(start_time)) {
                throw new HttpException({ success: false, error: 'Invalid start_time format (HH:MM expected)' }, HttpStatus.BAD_REQUEST);
            }

            if (!start_time) {
                start_time = istTimeStr;
            }

            // Ensure start_time is padded to 5 chars (HH:MM) just in case the regex changes
            if (start_time.length === 4) start_time = '0' + start_time;

            if (appointment_date === istDateStr && start_time < istTimeStr) {
                throw new HttpException({ success: false, error: 'Cannot book an appointment in the past (IST)' }, HttpStatus.BAD_REQUEST);
            }

            if (!end_time) {
                const [h, m] = start_time.split(':').map(Number);
                const endM = (m + 15) % 60;
                const endH = h + Math.floor((m + 15) / 60);
                end_time = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;
            }

            // Ensure start_time is padded to 5 chars (HH:MM) just in case the regex changes
            if (start_time.length === 4) start_time = '0' + start_time;
            
            if (end_time <= start_time) {
                throw new HttpException({ success: false, error: 'end_time must be strictly after start_time. Overnight appointments are not supported.' }, HttpStatus.BAD_REQUEST);
            }

            const doctorIdRaw = body.doctor_id;
            let doctor_id = doctorIdRaw && this.utils.isUuid(doctorIdRaw) ? doctorIdRaw : null;
            
            if (doctor_id) {
                const availability = await this.utils.checkGlobalDoctorAvailability(
                    supabase,
                    doctor_id,
                    appointment_date,
                    start_time,
                    end_time
                );

                if (!availability.isAvailable) {
                    let errorMessage = availability.reason || 'Selected time slot is not available.';
                    if (availability.conflictClinicId) {
                        errorMessage = availability.conflictClinicId === clinic_id 
                            ? 'Double Booking Detected. This slot is already taken at this clinic.' 
                            : 'Scheduling Conflict. The doctor is already booked at another clinic during this time slot.';
                    }
                    throw new HttpException(
                        { 
                            success: false, 
                            error: errorMessage 
                        }, 
                        HttpStatus.BAD_REQUEST
                    );
                }
            }

            const requestedType = typeof body.type === 'string' ? body.type : '';
            let type = 'Consultation';
            const normalizedType = requestedType.trim();
            if (this.allowedTypes.includes(normalizedType)) type = normalizedType;
            else if (!normalizedType || /ivf/i.test(normalizedType) || /other/i.test(normalizedType)) type = 'Consultation';

            let doctorNameSnapshot = body.doctor_name_snapshot ?? body.doctor_name ?? body.doctorName ?? body.consultantName ?? body.consultant ?? body.doctor;
            let nameSnapshot = body.patient_name_snapshot ?? body.name;
            const sexSnapshot = body.sex_snapshot ?? body.sex ?? body.gender;
            let patientPhoneSnapshot = body.patient_phone_snapshot ?? body.phone ?? body.mobile;
            const patientDobSnapshot = body.patient_dob_snapshot ?? body.dob;
            const patientEmailSnapshot = body.patient_email_snapshot ?? body.email;
            const patientAddressSnapshot = body.patient_address_snapshot ?? body.address ?? body.street;
            const patientPostalCodeSnapshot = body.patient_postal_code_snapshot ?? body.postalCode ?? body.postal_code ?? body.pin;
            const patientMaritalStatusSnapshot = body.patient_marital_status_snapshot ?? body.maritalStatus ?? body.marital_status;
            const patientAgeSnapshot = body.patient_age_snapshot ?? body.age;
            const source = body.source ?? body.referral_source ?? body.appointment_source;
            const referralDoctor = body.referral_doctor ?? body.referralDoctor;
            const referralDoctorPhone = body.referral_doctor_phone ?? body.referralDoctorPhone ?? body.refDoctorMobile;
            const referralNotes = body.referral_notes ?? body.referralNotes;

            if (!doctorNameSnapshot && doctor_id) doctorNameSnapshot = doctor_id;

            if (!patient_id && !lead_id) {
                if (body.name && body.phone) {
                    const { ids: orgIds } = await this.utils.getOrgClinicScope(supabase);
                    const { data: existingPatient } = await supabase.from('opdesk_sakhi_clinic_patients').select('id, name, mobile').eq('mobile', body.phone).in('clinic_id', orgIds).limit(1).maybeSingle();
                    if (existingPatient?.id) {
                        patient_id = existingPatient.id;
                        if (!nameSnapshot) nameSnapshot = existingPatient.name;
                        if (!patientPhoneSnapshot) patientPhoneSnapshot = existingPatient.mobile;
                    } else {
                        const { data: existingLead, error: existingLeadError } = await supabase.from('opdesk_sakhi_clinic_leads').select('id, name, phone').eq('phone', body.phone).eq('clinic_id', clinic_id).maybeSingle();
                        if (existingLeadError && existingLeadError.code !== 'PGRST116') throw existingLeadError;
                        if (existingLead?.id) {
                            lead_id = existingLead.id;
                            if (!nameSnapshot) nameSnapshot = existingLead.name ?? nameSnapshot;
                            if (!patientPhoneSnapshot) patientPhoneSnapshot = existingLead.phone ?? patientPhoneSnapshot;
                        } else {
                            const { data: newLead, error: leadError } = await supabase.from('opdesk_sakhi_clinic_leads').insert(this.utils.sanitizePayload({ clinic_id, name: body.name, phone: body.phone })).select('id, name, phone').single();
                            if (leadError) throw leadError;
                            lead_id = newLead?.id;
                            if (!nameSnapshot) nameSnapshot = newLead?.name ?? nameSnapshot;
                            if (!patientPhoneSnapshot) patientPhoneSnapshot = newLead?.phone ?? patientPhoneSnapshot;
                        }
                    }
                } else throw new HttpException({ success: false, error: 'patient_id or lead_id is required' }, HttpStatus.BAD_REQUEST);
            }

            // Resolve all clinics belonging to the current organization for cross-branch patient lookup
            let orgClinicIds: string[] = [clinic_id];
            let orgId = TenantContext.getOrganizationId();
            if (!orgId) {
                const { data: cRow } = await supabase.from('opdesk_clinics').select('organization_id').eq('id', clinic_id).maybeSingle();
                orgId = cRow?.organization_id || undefined;
            }
            if (orgId) {
                const { data: orgClinics } = await supabase.from('opdesk_clinics').select('id').eq('organization_id', orgId);
                if (orgClinics && orgClinics.length > 0) orgClinicIds = orgClinics.map((c: any) => c.id);
            }

            if (patient_id) {
                if (!this.utils.isUuid(patient_id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
                const { data: patient, error: patientError } = await supabase.from('opdesk_sakhi_clinic_patients').select('id, name, mobile, clinic_id').eq('id', patient_id).in('clinic_id', orgClinicIds).single();
                if (patientError?.code === 'PGRST116' || !patient) throw new HttpException({ success: false, error: 'Patient not found or belongs to another organization' }, HttpStatus.NOT_FOUND);
                if (patientError) throw patientError;
                if (!nameSnapshot) nameSnapshot = patient.name;
                if (!patientPhoneSnapshot) patientPhoneSnapshot = patient.mobile;
            } else if (lead_id && (!nameSnapshot || !patientPhoneSnapshot)) {
                const { data: leadRow, error: leadError } = await supabase.from('opdesk_sakhi_clinic_leads').select('name, phone').eq('id', lead_id).eq('clinic_id', clinic_id).single();
                if (leadError && leadError.code !== 'PGRST116') throw leadError;
                if (leadRow) {
                    if (!nameSnapshot) nameSnapshot = leadRow.name ?? nameSnapshot;
                    if (!patientPhoneSnapshot) patientPhoneSnapshot = leadRow.phone ?? patientPhoneSnapshot;
                }
            }

            if (doctor_id) {
                // Support multi-branch Doctors assigned via opdesk_clinic_staff as well as primary clinic_id
                const { data: membership } = await supabase
                    .from('opdesk_clinic_staff')
                    .select('user_id, role, is_active')
                    .eq('user_id', doctor_id)
                    .eq('clinic_id', clinic_id)
                    .eq('is_active', true)
                    .maybeSingle();

                const { data: doctorRow, error: doctorNameError } = await supabase
                    .from('opdesk_sakhi_clinic_users')
                    .select('id, first_name, last_name, clinic_id, role')
                    .eq('id', doctor_id)
                    .eq('role', 'Doctor')
                    .maybeSingle();
                if (doctorNameError && doctorNameError.code !== 'PGRST116') throw doctorNameError;
                const isAssignedHere = !!doctorRow && (doctorRow.clinic_id === clinic_id || !!membership);
                if (!isAssignedHere) throw new HttpException({ success: false, error: 'Doctor not found or not assigned to this branch' }, HttpStatus.BAD_REQUEST);

                // Check global leave across all branches + branch slot availability / doctor willingness
                if (appointment_date) {
                    const { data: leaveRow } = await supabase
                        .from('opdesk_sakhi_clinic_doctor_leaves')
                        .select('id, leave_type, reason')
                        .eq('doctor_id', doctor_id)
                        .eq('leave_date', appointment_date)
                        .maybeSingle();

                    if (leaveRow) {
                        throw new HttpException(
                            { success: false, error: `Doctor is on leave on ${appointment_date}${leaveRow.reason ? ` (${leaveRow.reason})` : ''}.` },
                            HttpStatus.CONFLICT,
                        );
                    }

                    if (start_time) {
                        const { data: daySlots } = await supabase
                            .from('opdesk_sakhi_clinic_availability_slots')
                            .select('id, start_time, end_time, capacity, booked_count, status')
                            .eq('doctor_id', doctor_id)
                            .eq('clinic_id', clinic_id)
                            .eq('slot_date', appointment_date);

                        if (daySlots && daySlots.length > 0) {
                            const matchingSlot = daySlots.find((s: any) => String(s.start_time).slice(0, 5) === String(start_time).slice(0, 5));
                            const isAvailable = matchingSlot && matchingSlot.status === 'AVAILABLE' && (matchingSlot.booked_count || 0) < (matchingSlot.capacity || 1);
                            if (!isAvailable && body?.doctor_willing !== true) {
                                throw new HttpException(
                                    {
                                        success: false,
                                        code: 'DOCTOR_SLOT_UNAVAILABLE',
                                        error: 'Doctor is not scheduled or slot is full at this time. Confirm doctor willingness to override.',
                                    },
                                    HttpStatus.CONFLICT,
                                );
                            }
                        }
                    }
                }

                const doctorFullName = [doctorRow.first_name, doctorRow.last_name].filter(Boolean).join(' ').trim();
                if (!doctorNameSnapshot || doctorNameSnapshot === doctor_id) doctorNameSnapshot = doctorFullName || doctor_id;
            }

            const payload = this.utils.sanitizePayload({
                clinic_id, patient_id, lead_id, doctor_id, appointment_date, start_time, end_time, type,
                status: body.status, visit_reason: body.visit_reason, resource_id: body.resource_id,
                patient_name_snapshot: nameSnapshot, sex_snapshot: sexSnapshot,
                doctor_name_snapshot: doctorNameSnapshot, patient_phone_snapshot: patientPhoneSnapshot,
                patient_dob_snapshot: patientDobSnapshot, patient_email_snapshot: patientEmailSnapshot,
                patient_address_snapshot: patientAddressSnapshot, patient_postal_code_snapshot: patientPostalCodeSnapshot,
                patient_marital_status_snapshot: patientMaritalStatusSnapshot, patient_age_snapshot: patientAgeSnapshot,
                source, referral_doctor: referralDoctor, referral_doctor_phone: referralDoctorPhone, referral_notes: referralNotes,
            });

            const { data, error } = await supabase.from('opdesk_sakhi_clinic_appointments').insert(payload).select().single();
            if (error) throw error;

            if (doctor_id) {
                // Increment slot count
                await this.utils.incrementSlotBooking(supabase, doctor_id, appointment_date, start_time);
            }

            const actor_id = TenantContext.getUserId();
            await this.emitEventSafe(DFO_EVENTS.APPOINTMENT_CREATED, new AppointmentEvent(
                clinic_id, actor_id, data.id, { action: 'create_appointment' }
            ));

            return { success: true, data };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error('POST /api/v1/clinics/appointments', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Get(':id')
    async getById(@Param('id') id: string) {
        if (!this.utils.isUuid(id)) {
            throw new HttpException({ success: false, error: 'Invalid appointment id', code: 'INVALID_APPOINTMENT_ID' }, HttpStatus.BAD_REQUEST);
        }
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();

        try {
            const { data, error } = await supabase
                .from('opdesk_sakhi_clinic_appointments')
                .select('id, patient_id, lead_id, doctor_id, appointment_date, start_time, end_time, type, status, visit_reason, resource_id, doctor_name_snapshot, cancellation_reason, cancelled_at, created_at, updated_at')
                .eq('id', id)
                .eq('clinic_id', clinic_id)
                .single();
            if (error?.code === 'PGRST116' || !data) {
                throw new HttpException({ success: false, error: 'Appointment not found', code: 'APPOINTMENT_NOT_FOUND' }, HttpStatus.NOT_FOUND);
            }
            if (error) throw error;
            return { success: true, data };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`GET /api/v1/clinics/appointments/${id}`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Patch(':id')
    async update(@Param('id') id: string, @Body() body: any) {
        if (!this.utils.isUuid(id)) {
            throw new HttpException({ success: false, error: 'Invalid appointment id', code: 'INVALID_APPOINTMENT_ID' }, HttpStatus.BAD_REQUEST);
        }
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();

        try {
            const { data: appointment, error: appointmentError } = await supabase
                .from('opdesk_sakhi_clinic_appointments').select('status, doctor_id, start_time, appointment_date').eq('id', id).eq('clinic_id', clinic_id).single();
            if (appointmentError?.code === 'PGRST116' || !appointment) {
                throw new HttpException({ success: false, error: 'Appointment not found', code: 'APPOINTMENT_NOT_FOUND' }, HttpStatus.NOT_FOUND);
            }
            if (appointmentError) throw appointmentError;
            if (['Completed', 'Canceled', 'No Show'].includes(appointment.status)) {
                throw new HttpException({ success: false, error: 'Cannot update a finalized appointment', code: 'STATUS_IMMUTABLE' }, HttpStatus.BAD_REQUEST);
            }

            let appointment_date = body.appointment_date ?? appointment.appointment_date;
            let start_time = body.start_time ?? appointment.start_time;

            const istNow = new Date(Date.now() + 330 * 60000);
            const istDateStr = istNow.toISOString().split('T')[0];
            const istTimeStr = istNow.toISOString().split('T')[1].slice(0, 5);

            if (body.appointment_date) {
                if (isNaN(new Date(body.appointment_date).getTime())) throw new HttpException({ success: false, error: 'Invalid appointment_date format' }, HttpStatus.BAD_REQUEST);
                if (body.appointment_date < istDateStr) {
                    throw new HttpException({ success: false, error: 'appointment_date cannot be in the past' }, HttpStatus.BAD_REQUEST);
                }
            }

            if (body.start_time && !/^([01]\d|2[0-3]):?([0-5]\d)$/.test(body.start_time)) {
                throw new HttpException({ success: false, error: 'Invalid start_time format (HH:MM expected)' }, HttpStatus.BAD_REQUEST);
            }

            if (appointment_date === istDateStr && start_time && String(start_time).slice(0, 5) < istTimeStr) {
                throw new HttpException({ success: false, error: 'Cannot reschedule an appointment to a past time (IST)' }, HttpStatus.BAD_REQUEST);
            }

            let endTime = body.end_time;
            if (!endTime && start_time) {
                const [h, m] = start_time.split(':').map(Number);
                const endM = (m + 15) % 60;
                const endH = h + Math.floor((m + 15) / 60);
                endTime = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;
            }

            // Ensure start_time is padded to 5 chars (HH:MM)
            if (start_time && start_time.length === 4) start_time = '0' + start_time;

            if (start_time && endTime && endTime <= start_time) {
                throw new HttpException({ success: false, error: 'end_time must be strictly after start_time. Overnight appointments are not supported.' }, HttpStatus.BAD_REQUEST);
            }

            let validatedDoctorId = body?.doctor_id;
            if (body?.doctor_id !== undefined) {
                if (!this.utils.isUuid(body.doctor_id)) {
                    validatedDoctorId = undefined;
                } else {
                    const { data: doctor, error: doctorError } = await supabase
                        .from('opdesk_sakhi_clinic_users').select('id').eq('id', body.doctor_id).eq('clinic_id', clinic_id).eq('role', 'Doctor').single();
                    if (doctorError?.code === 'PGRST116' || !doctor) {
                        throw new HttpException({ success: false, error: 'Doctor not found or invalid role', code: 'DOCTOR_NOT_FOUND' }, HttpStatus.BAD_REQUEST);
                    }
                    if (doctorError) throw doctorError;
                    
                    const checkDocId = validatedDoctorId ?? appointment.doctor_id;
                    if (checkDocId) {
                        const availability = await this.utils.checkGlobalDoctorAvailability(
                            supabase, checkDocId, appointment_date, start_time, endTime, id
                        );
                        if (!availability.isAvailable) {
                            let errorMessage = availability.reason || 'Selected time slot is not available.';
                            if (availability.conflictClinicId) {
                                errorMessage = availability.conflictClinicId === clinic_id 
                                    ? 'Double Booking Detected. This slot is already taken at this clinic.' 
                                    : 'Scheduling Conflict. The doctor is already booked at another clinic during this time slot.';
                            }
                            throw new HttpException(
                                { 
                                    success: false, 
                                    error: errorMessage 
                                }, 
                                HttpStatus.BAD_REQUEST
                            );
                        }
                    }
                }
            } else if (body.appointment_date || body.start_time) {
                 if (appointment.doctor_id) {
                        const availability = await this.utils.checkGlobalDoctorAvailability(
                            supabase, appointment.doctor_id, appointment_date, start_time, endTime, id
                        );
                        if (!availability.isAvailable) {
                            let errorMessage = availability.reason || 'Selected time slot is not available.';
                            if (availability.conflictClinicId) {
                                errorMessage = availability.conflictClinicId === clinic_id 
                                    ? 'Double Booking Detected. This slot is already taken at this clinic.' 
                                    : 'Scheduling Conflict. The doctor is already booked at another clinic during this time slot.';
                            }
                            throw new HttpException(
                                { 
                                    success: false, 
                                    error: errorMessage 
                                }, 
                                HttpStatus.BAD_REQUEST
                            );
                        }
                 }
            }

            const allowed = this.utils.sanitizePayload({
                appointment_date: body.appointment_date,
                start_time: body.start_time,
                end_time: endTime,
                doctor_id: validatedDoctorId,
                visit_reason: body.visit_reason,
            });

            const oldDoctor = appointment.doctor_id;
            const oldDate = appointment.appointment_date;
            const oldStartTime = appointment.start_time;
            
            const newDoctor = validatedDoctorId ?? oldDoctor;
            const newDate = appointment_date;
            const newStartTime = start_time;
            
            const timeOrDoctorChanged = (oldDoctor !== newDoctor) || (oldDate !== newDate) || (oldStartTime !== newStartTime);

            const { data, error } = await supabase.from('opdesk_sakhi_clinic_appointments').update(allowed).eq('id', id).eq('clinic_id', clinic_id).select().single();
            if (error?.code === 'PGRST116') {
                throw new HttpException({ success: false, error: 'Appointment not found', code: 'APPOINTMENT_NOT_FOUND' }, HttpStatus.NOT_FOUND);
            }
            if (error) throw error;

            if (timeOrDoctorChanged) {
                if (oldDoctor) await this.utils.decrementSlotBooking(supabase, oldDoctor, oldDate, oldStartTime);
                if (newDoctor) await this.utils.incrementSlotBooking(supabase, newDoctor, newDate, newStartTime);
            }

            await this.utils.backfillPatientSnapshot(supabase, id);

            const actor_id = TenantContext.getUserId();
            await this.emitEventSafe(DFO_EVENTS.APPOINTMENT_UPDATED, new AppointmentEvent(
                clinic_id, actor_id, id, { action: 'update_appointment' }
            ));

            return { success: true, data };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`PATCH /api/v1/clinics/appointments/${id}`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Patch(':id/status')
    async updateStatus(@Param('id') id: string, @Body() body: any) {
        if (!this.utils.isUuid(id)) {
            throw new HttpException({ success: false, error: 'Invalid appointment id', code: 'INVALID_APPOINTMENT_ID' }, HttpStatus.BAD_REQUEST);
        }
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

        const supabase = this.supabaseService.getClient();

        try {
            const status = body?.status;
            if (!status || !this.allowedStatuses.includes(status)) {
                throw new HttpException({ success: false, error: 'Invalid status value', code: 'INVALID_STATUS' }, HttpStatus.BAD_REQUEST);
            }

            const { data: appointment, error: appointmentError } = await supabase
                .from('opdesk_sakhi_clinic_appointments').select('status, doctor_id, appointment_date, start_time').eq('id', id).eq('clinic_id', clinic_id).single();
            if (appointmentError?.code === 'PGRST116' || !appointment) {
                throw new HttpException({ success: false, error: 'Appointment not found', code: 'APPOINTMENT_NOT_FOUND' }, HttpStatus.NOT_FOUND);
            }
            if (appointmentError) throw appointmentError;
            if (['Completed', 'Canceled', 'No Show'].includes(appointment.status)) {
                throw new HttpException({ success: false, error: 'Cannot update a finalized appointment', code: 'STATUS_IMMUTABLE' }, HttpStatus.BAD_REQUEST);
            }

            const timestamp = new Date().toISOString();
            const cancellationReason = body?.cancellation_reason ?? body?.reason ?? 'Cancelled by frontdesk';
            
            let token_number: string | undefined = undefined;
            if (status === 'Checked-In') {
                const { data: currentAppt } = await supabase.from('opdesk_sakhi_clinic_appointments').select('token_number').eq('id', id).single();
                if (!currentAppt?.token_number && appointment.doctor_id) {
                    token_number = await this.generateSmartToken(supabase, clinic_id, appointment.doctor_id, appointment.appointment_date);
                }
            }

            let queue_status;
            switch (status) {
                case 'Checked-In': queue_status = 'WAITING'; break;
                case 'In-Consultation': queue_status = 'IN_CONSULTATION'; break;
                case 'Completed': queue_status = 'COMPLETED'; break;
                case 'Canceled': queue_status = 'CANCELED'; break;
                case 'No Show': queue_status = 'NO_SHOW'; break;
                case 'Arrived': queue_status = 'ARRIVED'; break;
                case 'Scheduled': queue_status = 'SCHEDULED'; break;
            }

            const payload: any = this.utils.sanitizePayload({
                status,
                queue_status,
                cancellation_reason: status === 'Canceled' ? cancellationReason : undefined,
                cancelled_at: status === 'Canceled' ? timestamp : undefined,
            });

            if (token_number) {
                payload.token_number = token_number;
            }

            const { data, error } = await supabase.from('opdesk_sakhi_clinic_appointments').update(payload).eq('id', id).eq('clinic_id', clinic_id).select().single();
            if (error?.code === 'PGRST116') {
                throw new HttpException({ success: false, error: 'Appointment not found', code: 'APPOINTMENT_NOT_FOUND' }, HttpStatus.NOT_FOUND);
            }
            if (error) throw error;

            if (['Canceled', 'No Show'].includes(status) && !['Canceled', 'No Show'].includes(appointment.status)) {
                if (appointment.doctor_id) {
                    await this.utils.decrementSlotBooking(supabase, appointment.doctor_id, appointment.appointment_date, appointment.start_time);
                }
            } else if (!['Canceled', 'No Show'].includes(status) && ['Canceled', 'No Show'].includes(appointment.status)) {
                if (appointment.doctor_id) {
                    await this.utils.incrementSlotBooking(supabase, appointment.doctor_id, appointment.appointment_date, appointment.start_time);
                }
            }

            const actor_id = TenantContext.getUserId();
            await this.emitEventSafe(DFO_EVENTS.APPOINTMENT_STATUS_CHANGED, new AppointmentEvent(
                clinic_id, actor_id, id, { action: 'update_appointment_status', previousStatus: appointment.status, newStatus: status }
            ));

            return { success: true, data };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`PATCH /api/v1/clinics/appointments/${id}/status`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('walk-in-express')
    async walkInExpress(@Body() body: any) {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();

        try {
            const { name, phone, doctor_id, gender, visit_reason } = body;
            if (!name || !phone || !doctor_id) {
                throw new HttpException({ success: false, error: 'Name, phone, and doctor_id are required' }, HttpStatus.BAD_REQUEST);
            }

            // 1. Resolve or Create Patient
            let patient_id;
            // Exact match on mobile and name (case insensitive) across the organization
            const { ids: orgIds } = await this.utils.getOrgClinicScope(supabase);
            const { data: existingPatient } = await supabase.from('opdesk_sakhi_clinic_patients')
                .select('id')
                .eq('mobile', phone)
                .ilike('name', name)
                .in('clinic_id', orgIds)
                .limit(1)
                .maybeSingle();
            
            if (existingPatient?.id) {
                patient_id = existingPatient.id;
            } else {
                const { data: newPatient, error: patientError } = await supabase.from('opdesk_sakhi_clinic_patients').insert([{
                    clinic_id,
                    name,
                    mobile: phone,
                    gender: gender || 'Unknown',
                    status: 'Active'
                }]).select('id').single();
                if (patientError) throw patientError;
                patient_id = newPatient.id;
            }

            // 2. Determine Token Logic (Smart Tokens)
            const today = new Date();
            const localDateStr = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString().split('T')[0];
            const currentTimeStr = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString().split('T')[1].slice(0, 5);

            const tokenNumber = await this.generateSmartToken(supabase, clinic_id, doctor_id, localDateStr);

            // 3. Create Appointment and Check-In
            const payload = {
                clinic_id,
                patient_id,
                doctor_id,
                appointment_date: localDateStr,
                start_time: currentTimeStr,
                type: 'Consultation',
                status: 'Checked-In',
                visit_reason: visit_reason || 'Walk-in',
                token_number: tokenNumber,
                patient_name_snapshot: name,
                patient_phone_snapshot: phone
            };

            const { data: appointment, error: appointmentError } = await supabase.from('opdesk_sakhi_clinic_appointments').insert([payload]).select().single();
            if (appointmentError) throw appointmentError;

            // Trigger events
            const actor_id = TenantContext.getUserId();
            await this.emitEventSafe(DFO_EVENTS.APPOINTMENT_CREATED, new AppointmentEvent(
                clinic_id, actor_id, appointment.id, { action: 'walk_in_express' }
            ));

            return { success: true, data: appointment, token: tokenNumber };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`POST /api/v1/clinics/appointments/walk-in-express`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post(':id/checkin-convert')
    async checkinAndConvert(@Param('id') id: string, @Body() body: any) {
        if (!this.utils.isUuid(id)) {
            throw new HttpException({ success: false, error: 'Invalid appointment id', code: 'INVALID_APPOINTMENT_ID' }, HttpStatus.BAD_REQUEST);
        }
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();

        try {
            // 1. Fetch Appointment
            const { data: appointment, error: apptError } = await supabase
                .from('opdesk_sakhi_clinic_appointments')
                .select('id, clinic_id, patient_id, lead_id, doctor_id, appointment_date, start_time, status, token_number, patient_name_snapshot, patient_phone_snapshot, patient_age_snapshot, sex_snapshot, patient_email_snapshot, patient_address_snapshot, patient_postal_code_snapshot, patient_marital_status_snapshot, patient_dob_snapshot')
                .eq('id', id)
                .eq('clinic_id', clinic_id)
                .single();

            if (apptError?.code === 'PGRST116' || !appointment) {
                throw new HttpException({ success: false, error: 'Appointment not found', code: 'APPOINTMENT_NOT_FOUND' }, HttpStatus.NOT_FOUND);
            }
            if (apptError) throw apptError;

            if (['Completed', 'Canceled', 'No Show'].includes(appointment.status)) {
                throw new HttpException({ success: false, error: 'Cannot check in a finalized appointment', code: 'STATUS_IMMUTABLE' }, HttpStatus.BAD_REQUEST);
            }

            if (appointment.patient_id) {
                // Patient is already registered. Perform direct check-in seamlessly!
                let token_number = appointment.token_number;
                if (!token_number && appointment.doctor_id) {
                    token_number = await this.generateSmartToken(supabase, clinic_id, appointment.doctor_id, appointment.appointment_date);
                }

                const timestamp = new Date().toISOString();
                const apptUpdatePayload: any = this.utils.sanitizePayload({
                    status: 'Checked-In',
                    queue_status: 'WAITING',
                    token_number,
                });

                const { data: updatedAppointment, error: updateApptError } = await supabase
                    .from('opdesk_sakhi_clinic_appointments')
                    .update(apptUpdatePayload)
                    .eq('id', id)
                    .eq('clinic_id', clinic_id)
                    .select()
                    .single();

                if (updateApptError) throw updateApptError;

                const { data: existingPatient } = await supabase
                    .from('opdesk_sakhi_clinic_patients')
                    .select('id, uhid')
                    .eq('id', appointment.patient_id)
                    .eq('clinic_id', clinic_id)
                    .maybeSingle();

                const actor_id = TenantContext.getUserId();
                await this.emitEventSafe(DFO_EVENTS.APPOINTMENT_STATUS_CHANGED, new AppointmentEvent(
                    clinic_id, actor_id, id, { action: 'update_appointment_status', previousStatus: appointment.status, newStatus: 'Checked-In' }
                ));

                return {
                    success: true,
                    data: {
                        appointment: updatedAppointment,
                        patient_id: appointment.patient_id,
                        uhid: existingPatient?.uhid || null,
                        token_number,
                        status: 'Checked-In',
                    },
                };
            }

            if (!appointment.lead_id) {
                throw new HttpException({ success: false, error: 'Appointment does not have an associated lead to convert', code: 'NO_LEAD_ATTACHED' }, HttpStatus.BAD_REQUEST);
            }

            // 2. Fetch Lead
            const { data: lead, error: leadError } = await supabase
                .from('opdesk_sakhi_clinic_leads')
                .select('*')
                .eq('id', appointment.lead_id)
                .eq('clinic_id', clinic_id)
                .single();

            if (leadError?.code === 'PGRST116' || !lead) {
                throw new HttpException({ success: false, error: 'Associated lead not found', code: 'LEAD_NOT_FOUND' }, HttpStatus.NOT_FOUND);
            }
            if (leadError) throw leadError;

            if (lead.status === 'Converted') {
                throw new HttpException({ success: false, error: 'Associated lead is already marked as converted', code: 'LEAD_ALREADY_CONVERTED' }, HttpStatus.BAD_REQUEST);
            }

            const tv = this.utils.toValue.bind(this.utils);

            // 3. Strict Phone & Age Validation
            const mobileInput = tv(body?.mobile) ?? tv(body?.phone) ?? appointment.patient_phone_snapshot ?? lead.phone;
            const phoneStr = String(mobileInput || '').trim();
            if (!isValidPhoneNumber(phoneStr)) {
                throw new HttpException({ success: false, error: 'Invalid phone number format. Please provide a valid mobile number.' }, HttpStatus.BAD_REQUEST);
            }
            const cleanPhone = formatPhoneNumber(phoneStr);

            const ageInput = tv(body?.age) ?? appointment.patient_age_snapshot ?? lead.age;
            const ageStr = String(ageInput ?? '').trim();
            if (!ageStr || isNaN(parseInt(ageStr, 10))) {
                throw new HttpException({ success: false, error: 'A valid numeric age is required for patient registration.' }, HttpStatus.BAD_REQUEST);
            }

            // 4. Decrypt problem and prep credentials
            const decryptedProblem = lead.problem ? this.encryption.decrypt(lead.problem) : '';
            const uhid = tv(body?.uhid) || (await this.utils.generateUhid(supabase));
            const rawPin = Math.floor(1000 + Math.random() * 9000).toString();
            const pin_hash = await bcrypt.hash(rawPin, 10);
            const registration_date = tv(body?.registration_date) || tv(body?.date) || new Date().toISOString().slice(0, 10);

            const patientName = tv(body?.name) || appointment.patient_name_snapshot || lead.name;
            const patientGender = tv(body?.gender) || tv(body?.sex) || appointment.sex_snapshot || lead.gender || null;

            const patientPayload = this.utils.sanitizePayload({
                uhid,
                name: patientName,
                mobile: cleanPhone,
                relation: tv(body?.relation),
                marital_status: tv(body?.marital_status) ?? tv(body?.maritalStatus) ?? appointment.patient_marital_status_snapshot ?? null,
                gender: patientGender,
                dob: tv(body?.dob) ?? appointment.patient_dob_snapshot,
                age: ageStr,
                blood_group: tv(body?.blood_group) ?? tv(body?.bloodGroup),
                aadhar: tv(body?.aadhar),
                email: tv(body?.email) ?? appointment.patient_email_snapshot,
                house: tv(body?.house),
                street: tv(body?.street) ?? tv(body?.address) ?? appointment.patient_address_snapshot,
                area: tv(body?.area),
                city: tv(body?.city),
                district: tv(body?.district),
                state: tv(body?.state),
                postal_code: tv(body?.postal_code) ?? tv(body?.postalCode) ?? appointment.patient_postal_code_snapshot,
                emergency_contact_name: tv(body?.emergency_contact_name) || lead.guardian_name,
                emergency_contact_phone: tv(body?.emergency_contact_phone),
                emergency_contact_relation: tv(body?.emergency_contact_relation),
                assigned_doctor_id: tv(body?.assigned_doctor_id) || appointment.doctor_id,
                referral_doctor: tv(body?.referral_doctor) ?? tv(body?.referralDoctor),
                registration_date,
                status: tv(body?.status) || 'ACTIVE',
                pin_hash,
            });

            // 5. Execute atomic lead-to-patient conversion RPC
            const { data: rpcResult, error: rpcError } = await supabase.rpc('convert_lead_to_patient', {
                p_lead_id: appointment.lead_id,
                p_clinic_id: clinic_id,
                p_patient_data: patientPayload,
                p_clinical_note: decryptedProblem,
            });

            if (rpcError) {
                if (rpcError.message?.includes('already exists')) {
                    throw new HttpException({ success: false, error: 'Patient with this mobile already exists' }, HttpStatus.CONFLICT);
                }
                throw rpcError;
            }

            const patient_id = rpcResult.patient_id;

            // 6. Generate Smart Token for Queue Check-In
            const today = appointment.appointment_date || new Date().toISOString().split('T')[0];
            let token_number = appointment.token_number;
            if (!token_number && appointment.doctor_id) {
                token_number = await this.generateSmartToken(supabase, clinic_id, appointment.doctor_id, today);
            }

            // 7. Update Appointment with patient_id, Checked-In status and token
            const timestamp = new Date().toISOString();
            const apptUpdatePayload = this.utils.sanitizePayload({
                patient_id,
                lead_id: null,
                status: 'Checked-In',
                queue_status: 'WAITING',
                token_number,
                patient_name_snapshot: patientName,
                patient_phone_snapshot: cleanPhone,
                patient_age_snapshot: ageStr,
                sex_snapshot: patientGender,
            });

            const { data: updatedAppointment, error: updateApptError } = await supabase
                .from('opdesk_sakhi_clinic_appointments')
                .update(apptUpdatePayload)
                .eq('id', id)
                .eq('clinic_id', clinic_id)
                .select()
                .single();

            if (updateApptError) throw updateApptError;

            // 8. Emit Events
            const actor_id = TenantContext.getUserId();
            await this.emitEventSafe(DFO_EVENTS.PATIENT_CREATED, new PatientEvent(
                clinic_id, actor_id, patient_id, { action: 'create_patient_from_lead', lead_id: appointment.lead_id, appointment_id: id }
            ));

            await this.emitEventSafe(DFO_EVENTS.LEAD_UPDATED, new LeadEvent(
                clinic_id, actor_id, appointment.lead_id, { action: 'convert_lead', status: 'Converted', patient_id }
            ));

            await this.emitEventSafe(DFO_EVENTS.APPOINTMENT_UPDATED, new AppointmentEvent(
                clinic_id, actor_id, id, { action: 'link_converted_patient', patient_id }
            ));

            await this.emitEventSafe(DFO_EVENTS.APPOINTMENT_STATUS_CHANGED, new AppointmentEvent(
                clinic_id, actor_id, id, { action: 'update_appointment_status', previousStatus: appointment.status, newStatus: 'Checked-In' }
            ));

            return {
                success: true,
                data: {
                    appointment: updatedAppointment,
                    patient_id,
                    uhid,
                    token_number,
                    status: 'Checked-In',
                },
                generatedPin: rawPin,
            };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`POST /api/v1/clinics/appointments/${id}/checkin-convert`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    private async generateSmartToken(supabase: any, clinic_id: string, doctor_id: string, dateStr: string): Promise<string> {
        // Check how many doctors in clinic
        const { count: doctorCount } = await supabase.from('opdesk_sakhi_clinic_users')
            .select('id', { count: 'exact', head: true })
            .eq('clinic_id', clinic_id).eq('role', 'Doctor');

        let prefix = 'T-';
        if (doctorCount && doctorCount > 1 && doctor_id) {
            // Get doctor name for prefix
            const { data: doctor } = await supabase.from('opdesk_sakhi_clinic_users').select('first_name, last_name').eq('id', doctor_id).single();
            if (doctor && doctor.first_name) {
                let init = doctor.first_name.charAt(0).toUpperCase();
                if (doctor.last_name) {
                    init += doctor.last_name.charAt(0).toUpperCase();
                } else {
                    init = doctor.first_name.substring(0, 3).toUpperCase();
                }
                prefix = init + '-';
            }
        }

        // Count today's active appointments to determine queue number
        const { count: appointmentsCount } = await supabase.from('opdesk_sakhi_clinic_appointments')
            .select('id', { count: 'exact', head: true })
            .eq('clinic_id', clinic_id)
            .eq('appointment_date', dateStr)
            .not('token_number', 'is', null);
        
        // Note: For extreme concurrency, we might want to check if the generated token already exists in a retry loop.
        // Or simply rely on the count of appointments that ALREADY have a token today.
        const nextQueueNumber = (appointmentsCount || 0) + 1;
        return `${prefix}${nextQueueNumber}`;
    }

    @Post('reconcile-stale')
    async reconcileStale(@Query('date') dateLimit?: string) {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const result = await this.reconcileStaleAppointments(clinic_id, dateLimit);
        return { success: true, ...result };
    }

    async reconcileStaleAppointments(clinic_id: string, dateLimit?: string) {
        const supabase = this.supabaseService.getClient();
        const now = new Date();
        const localToday = dateLimit || new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().split('T')[0];

        try {
            // Find all appointments before today that are still in an open / unfinalized state
            const { data: staleAppts, error: fetchErr } = await supabase
                .from('opdesk_sakhi_clinic_appointments')
                .select('id, patient_id, doctor_id, appointment_date, start_time, status, queue_status')
                .eq('clinic_id', clinic_id)
                .lt('appointment_date', localToday)
                .in('status', ['Checked-In', 'In-Consultation', 'Arrived', 'Scheduled', 'Expected']);

            if (fetchErr) {
                this.logger.error('Failed to query stale appointments', fetchErr);
                throw fetchErr;
            }

            if (!staleAppts || staleAppts.length === 0) {
                return { reconciled_count: 0, completed: 0, no_show: 0, canceled: 0 };
            }

            const patientIds = Array.from(new Set(staleAppts.map((a: any) => a.patient_id).filter(Boolean)));
            const patientsWithClinicalData = new Set<string>();

            if (patientIds.length > 0) {
                const [notesRes, rxRes, vitalsRes] = await Promise.all([
                    supabase.from('opdesk_sakhi_clinical_notes')
                        .select('patient_id')
                        .eq('clinic_id', clinic_id)
                        .in('patient_id', patientIds),
                    supabase.from('opdesk_sakhi_clinic_prescriptions')
                        .select('patient_id')
                        .eq('clinic_id', clinic_id)
                        .in('patient_id', patientIds),
                    supabase.from('opdesk_sakhi_clinic_patient_vitals')
                        .select('patient_id')
                        .in('patient_id', patientIds),
                ]);
                for (const r of notesRes.data || []) patientsWithClinicalData.add(r.patient_id);
                for (const r of rxRes.data || []) patientsWithClinicalData.add(r.patient_id);
                for (const r of vitalsRes.data || []) patientsWithClinicalData.add(r.patient_id);
            }

            const completedIds: string[] = [];
            const checkedInNoShowIds: string[] = [];
            const unattendedNoShowIds: string[] = [];
            const slotDecrements: any[] = [];

            for (const appt of staleAppts) {
                const hasClinicalData = Boolean(appt.patient_id && patientsWithClinicalData.has(appt.patient_id));
                if (hasClinicalData) {
                    completedIds.push(appt.id);
                } else if (appt.status === 'Checked-In' || appt.status === 'Arrived' || appt.status === 'In-Consultation') {
                    checkedInNoShowIds.push(appt.id);
                    if (appt.doctor_id && appt.appointment_date && appt.start_time) slotDecrements.push(appt);
                } else {
                    unattendedNoShowIds.push(appt.id);
                    if (appt.doctor_id && appt.appointment_date && appt.start_time) slotDecrements.push(appt);
                }
            }

            const nowIso = new Date().toISOString();
            const updateOps: PromiseLike<any>[] = [];
            if (completedIds.length > 0) {
                updateOps.push(
                    supabase.from('opdesk_sakhi_clinic_appointments')
                        .update({ status: 'Completed', queue_status: 'COMPLETED', completed_at: nowIso })
                        .in('id', completedIds)
                        .eq('clinic_id', clinic_id)
                );
            }
            if (checkedInNoShowIds.length > 0) {
                updateOps.push(
                    supabase.from('opdesk_sakhi_clinic_appointments')
                        .update({
                            status: 'No Show',
                            queue_status: 'NO_SHOW',
                            cancellation_reason: 'Auto-closed: Unfinalized previous shift check-in',
                            cancelled_at: nowIso,
                        })
                        .in('id', checkedInNoShowIds)
                        .eq('clinic_id', clinic_id)
                );
            }
            if (unattendedNoShowIds.length > 0) {
                updateOps.push(
                    supabase.from('opdesk_sakhi_clinic_appointments')
                        .update({
                            status: 'No Show',
                            queue_status: 'NO_SHOW',
                            cancellation_reason: 'Auto-closed: Unattended scheduled appointment',
                            cancelled_at: nowIso,
                        })
                        .in('id', unattendedNoShowIds)
                        .eq('clinic_id', clinic_id)
                );
            }
            await Promise.all(updateOps);
            for (const appt of slotDecrements) {
                await this.utils.decrementSlotBooking(supabase, appt.doctor_id, appt.appointment_date, appt.start_time);
            }

            const completedCount = completedIds.length;
            const noShowCount = checkedInNoShowIds.length;
            const canceledCount = unattendedNoShowIds.length;

            this.logger.log(`Reconciled ${staleAppts.length} stale appointments for clinic ${clinic_id} (Completed: ${completedCount}, No Show: ${noShowCount}, Canceled/Other: ${canceledCount})`);
            return {
                reconciled_count: staleAppts.length,
                completed: completedCount,
                no_show: noShowCount,
                canceled: canceledCount
            };
        } catch (error: any) {
            this.logger.error('reconcileStaleAppointments error', error);
            throw error;
        }
    }
}

