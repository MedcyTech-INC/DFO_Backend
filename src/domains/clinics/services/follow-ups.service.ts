import { Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { ClinicsSupabaseService } from './clinics-supabase.service';

export interface CreateFollowUpDto {
    patient_id: string;
    doctor_id?: string;
    follow_up_date: string;
    reason?: string;
}

export interface UpdateFollowUpDto {
    status?: 'Pending' | 'Called' | 'Appointment Booked' | 'Cancelled';
    notes?: string;
}

@Injectable()
export class FollowUpsService {
    private readonly logger = new Logger(FollowUpsService.name);

    constructor(private supabaseService: ClinicsSupabaseService) {}

    async createFollowUp(clinicId: string, payload: CreateFollowUpDto) {
        try {
            const { data, error } = await this.supabaseService.getClient()
                .from('opdesk_follow_ups')
                .insert([{
                    clinic_id: clinicId,
                    patient_id: payload.patient_id,
                    doctor_id: payload.doctor_id,
                    follow_up_date: payload.follow_up_date,
                    reason: payload.reason,
                    status: 'Pending'
                }])
                .select()
                .single();

            if (error) throw error;
            return { success: true, data };
        } catch (error) {
            this.logger.error(`Failed to create follow-up: ${error.message}`, error.stack);
            throw new InternalServerErrorException(`Could not create follow-up: ${error.message || JSON.stringify(error)}`);
        }
    }

    async getFollowUps(clinicId: string, filters?: { patient_id?: string; date?: string; status?: string; organization_id?: string }) {
        try {
            const supabase = this.supabaseService.getClient();
            let allowedClinicIds: string[] = clinicId ? [clinicId] : [];
            const branchMap: Record<string, { name: string; branch_code: string | null }> = {};
            if (filters?.organization_id) {
                const { data: orgClinics } = await supabase
                    .from('opdesk_clinics')
                    .select('id, name, branch_code')
                    .eq('organization_id', filters.organization_id);
                if (orgClinics && orgClinics.length > 0) {
                    allowedClinicIds = orgClinics.map((c: any) => c.id);
                    for (const c of orgClinics) {
                        branchMap[c.id] = { name: c.name, branch_code: c.branch_code || null };
                    }
                }
            } else if (clinicId) {
                const { data: singleClinic } = await supabase
                    .from('opdesk_clinics')
                    .select('id, name, branch_code')
                    .eq('id', clinicId)
                    .maybeSingle();
                if (singleClinic) {
                    branchMap[singleClinic.id] = { name: singleClinic.name, branch_code: singleClinic.branch_code || null };
                }
            }

            let query = supabase
                .from('opdesk_follow_ups')
                .select(`
                    *,
                    patient:patient_id(name, mobile, uhid),
                    doctor:doctor_id(
                        role,
                        sakhi_clinic_users:opdesk_sakhi_clinic_users(
                            first_name,
                            last_name
                        )
                    )
                `)
                .order('follow_up_date', { ascending: true });

            if (allowedClinicIds.length === 1) {
                query = query.eq('clinic_id', allowedClinicIds[0]);
            } else if (allowedClinicIds.length > 1) {
                query = query.in('clinic_id', allowedClinicIds);
            }

            if (filters?.patient_id) {
                query = query.eq('patient_id', filters.patient_id);
            }
            if (filters?.date) {
                query = query.eq('follow_up_date', filters.date);
            }
            if (filters?.status) {
                query = query.eq('status', filters.status);
            }

            const { data, error } = await query;
            if (error) throw error;

            const mappedData = data.map((f: any) => ({
                ...f,
                branch_code: branchMap[f.clinic_id]?.branch_code || null,
                branch_name: branchMap[f.clinic_id]?.name || null,
                patient: f.patient ? {
                    ...f.patient,
                    fullname: f.patient.name || 'Unknown Patient',
                    phone: f.patient.mobile || ''
                } : null,
                doctor: f.doctor ? {
                    ...f.doctor,
                    name: f.doctor.sakhi_clinic_users?.name || 
                          [f.doctor.sakhi_clinic_users?.first_name, f.doctor.sakhi_clinic_users?.last_name].filter(Boolean).join(' ') || 
                          'Unknown Doctor'
                } : null
            }));

            return { success: true, data: mappedData };
        } catch (error) {
            this.logger.error(`Failed to fetch follow-ups: ${error.message}`, error.stack);
            throw new InternalServerErrorException(`Could not fetch follow-ups: ${error.message || JSON.stringify(error)}`);
        }
    }

    async updateFollowUp(clinicId: string, followUpId: string, payload: UpdateFollowUpDto) {
        try {
            const updatePayload: any = { updated_at: new Date().toISOString() };
            if (payload.status) updatePayload.status = payload.status;
            if (payload.notes !== undefined) updatePayload.notes = payload.notes;

            const { data, error } = await this.supabaseService.getClient()
                .from('opdesk_follow_ups')
                .update(updatePayload)
                .eq('id', followUpId)
                .eq('clinic_id', clinicId)
                .select()
                .single();

            if (error) throw error;
            return { success: true, data };
        } catch (error) {
            this.logger.error(`Failed to update follow-up: ${error.message}`, error.stack);
            throw new InternalServerErrorException('Could not update follow-up');
        }
    }
}
