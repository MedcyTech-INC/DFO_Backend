import { Controller, Post, Get, Patch, Delete, Param, Query, Body, Logger, HttpException, HttpStatus, UseGuards, Req } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ClinicsSupabaseService } from '../services/clinics-supabase.service';
import { SuperAdminGuard } from '../guards/super-admin.guard';
import { CreateClinicDto } from '../dto/create-clinic.dto';
import { StaffCacheService } from '../services/staff-cache.service';
import { DFO_EVENTS } from '../../../infrastructure/events/event-constants';
import { StaffEvent } from '../../../infrastructure/events/event-payloads';
import * as bcrypt from 'bcrypt';
import { v4 as uuidv4 } from 'uuid';

@Controller('api/v1/superadmin')
@UseGuards(SuperAdminGuard)
export class SuperAdminController {
    private readonly logger = new Logger(SuperAdminController.name);
    private analyticsCache: { total_clinics: number, total_patients: number, total_files: number } | null = null;
    private cacheExpiry: number = 0;

    constructor(
        private readonly supabaseService: ClinicsSupabaseService,
        private readonly staffCache: StaffCacheService,
        @InjectQueue('dfo_events_queue') private readonly eventsQueue: Queue,
    ) {}

    @Post('clinics')
    async createClinic(@Req() req: any, @Body() body: CreateClinicDto) {
        const {
            clinic_name,
            owner_name,
            owner_email,
            owner_role,
            request_id,
            specialty,
            organization_id,
            organization_name,
            branch_code,
            make_org_admin,
        } = body;
        const supabase = this.supabaseService.getClient();
        const super_admin_id = req.user?.sub;

        if (!super_admin_id) {
            throw new HttpException({ success: false, error: 'Unauthorized: Missing super admin identity' }, HttpStatus.UNAUTHORIZED);
        }

        try {
            // 1. Resolve or create Organization so zero orphan clinics are created
            let resolvedOrgId: string | null = organization_id || null;
            const normalizedBranchCode = branch_code ? branch_code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '') : null;

            if (resolvedOrgId) {
                const { data: orgRow } = await supabase
                    .from('opdesk_organizations')
                    .select('id')
                    .eq('id', resolvedOrgId)
                    .maybeSingle();
                if (!orgRow) {
                    throw new HttpException({ success: false, error: 'Selected organization not found' }, HttpStatus.BAD_REQUEST);
                }

                if (normalizedBranchCode) {
                    const { data: dupBranch } = await supabase
                        .from('opdesk_clinics')
                        .select('id')
                        .eq('organization_id', resolvedOrgId)
                        .eq('branch_code', normalizedBranchCode)
                        .maybeSingle();
                    if (dupBranch) {
                        throw new HttpException({ success: false, error: `Branch code '${normalizedBranchCode}' already exists in this organization` }, HttpStatus.CONFLICT);
                    }
                }
            } else {
                const orgDisplayName = (organization_name || clinic_name || '').trim();
                const { data: existingOrg } = await supabase
                    .from('opdesk_organizations')
                    .select('id')
                    .ilike('name', orgDisplayName)
                    .maybeSingle();

                if (existingOrg) {
                    resolvedOrgId = existingOrg.id;
                } else {
                    const { data: createdOrg, error: orgErr } = await supabase
                        .from('opdesk_organizations')
                        .insert({ name: orgDisplayName, is_active: true })
                        .select('id')
                        .single();
                    if (orgErr) throw orgErr;
                    resolvedOrgId = createdOrg.id;
                }
            }

            const idempotency_key = request_id || uuidv4();
            const tempPassword = 'Temporary123!';
            const password_hash = await bcrypt.hash(tempPassword, 10);
            const role = owner_role || 'Doctor';

            // Call atomic RPC
            const { data: rpcData, error: rpcError } = await supabase.rpc('atomic_create_clinic', {
                p_request_id: idempotency_key,
                p_clinic_name: clinic_name,
                p_owner_name: owner_name,
                p_owner_email: owner_email,
                p_owner_role: role,
                p_password_hash: password_hash,
                p_super_admin_id: super_admin_id
            });

            if (rpcError) {
                this.logger.error('RPC execution failed', rpcError);
                throw new HttpException({ success: false, error: 'Internal Server Error during creation' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }

            // Check structured response
            if (rpcData?.status === 'error') {
                if (rpcData.code === 'EMAIL_ALREADY_REGISTERED') {
                    // Log the conflict
                    this.logger.warn(`Clinic creation failed: Email ${owner_email} is already registered.`);
                    
                    // Emit event for observability
                    await this.eventsQueue.add('CLINIC_CREATION_FAILED', {
                        action: 'clinic_creation_conflict',
                        email: owner_email,
                        super_admin_id,
                        timestamp: new Date().toISOString()
                    }, { attempts: 3 });

                    throw new HttpException({ 
                        success: false, 
                        error: 'Owner email is already registered. Please use a different email address.',
                        code: 'EMAIL_ALREADY_REGISTERED',
                        conflict_email: owner_email
                    }, HttpStatus.CONFLICT);
                }
                
                if (rpcData.code === 'UNAUTHORIZED') {
                    throw new HttpException({ success: false, error: rpcData.message }, HttpStatus.FORBIDDEN);
                }
                
                throw new HttpException({ success: false, error: rpcData.message || 'Unknown error occurred' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }

            // Success (either new creation or idempotent hit)
            const isIdempotent = rpcData.idempotent === true;
            if (isIdempotent) {
                this.logger.log(`Idempotent hit for clinic creation request ${idempotency_key}`);
            }

            // Stamp organization_id, branch_code, specialty on clinic & org link on owner
            if (rpcData?.clinic_id) {
                const clinicPatch: any = { organization_id: resolvedOrgId };
                if (specialty) clinicPatch.specialty = specialty;
                if (normalizedBranchCode) clinicPatch.branch_code = normalizedBranchCode;

                try {
                    await supabase.from('opdesk_clinics').update(clinicPatch).eq('id', rpcData.clinic_id);
                } catch (err) {
                    this.logger.error('Failed to update clinic org/branch metadata', err);
                }

                if (rpcData?.admin_id) {
                    try {
                        await supabase
                            .from('opdesk_sakhi_clinic_users')
                            .update({
                                organization_id: resolvedOrgId,
                                ...(make_org_admin ? { is_org_admin: true } : {}),
                            })
                            .eq('id', rpcData.admin_id);

                        await supabase.from('opdesk_clinic_staff').upsert({
                            user_id: rpcData.admin_id,
                            clinic_id: rpcData.clinic_id,
                            role,
                            is_active: true,
                        }, { onConflict: 'user_id, clinic_id' });
                    } catch (err) {
                        this.logger.error('Failed to sync owner org/staff link', err);
                    }
                }
            }

            return { 
                success: true, 
                message: isIdempotent ? 'Clinic already created (idempotent request)' : 'Clinic and Admin created successfully',
                data: {
                    clinic: { id: rpcData.clinic_id, name: clinic_name, specialty, organization_id: resolvedOrgId, branch_code: normalizedBranchCode },
                    admin: { id: rpcData.admin_id, name: owner_name, email: owner_email, role, clinic_id: rpcData.clinic_id, organization_id: resolvedOrgId, is_clinic_admin: true, is_org_admin: Boolean(make_org_admin) }
                } 
            };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error('POST /api/v1/superadmin/clinics', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Get('clinics')
    async getClinics() {
        const supabase = this.supabaseService.getClient();
        try {
            const { data: clinics, error } = await supabase
                .from('opdesk_clinics')
                .select('*')
                .eq('is_active', true)
                .order('created_at', { ascending: false });

            if (error) throw error;
            
            const { data: users, error: usersError } = await supabase
                .from('opdesk_sakhi_clinic_users')
                .select('clinic_id, id');
            
            if (usersError) throw usersError;

            const clinicsWithCounts = (clinics || []).map(clinic => ({
                ...clinic,
                users_count: (users || []).filter((u: any) => u.clinic_id === clinic.id).length
            }));

            return { success: true, data: clinicsWithCounts };
        } catch (error: any) {
            this.logger.error('GET /api/v1/superadmin/clinics', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }
    @Get('analytics')
    async getAnalytics() {
        if (Date.now() < this.cacheExpiry && this.analyticsCache) {
            return { success: true, data: this.analyticsCache, cached: true };
        }

        const supabase = this.supabaseService.getClient();
        try {
            const results = await Promise.allSettled([
                supabase.from('opdesk_clinics').select('*', { count: 'exact', head: true }).eq('is_active', true),
                supabase.from('opdesk_sakhi_clinic_patients').select('*', { count: 'exact', head: true }),
                supabase.from('opdesk_sakhi_clinic_documents').select('*', { count: 'exact', head: true })
            ]);

            const total_clinics = results[0].status === 'fulfilled' && !results[0].value.error ? results[0].value.count : 0;
            const total_patients = results[1].status === 'fulfilled' && !results[1].value.error ? results[1].value.count : 0;
            const total_files = results[2].status === 'fulfilled' && !results[2].value.error ? results[2].value.count : 0;

            if (results[0].status === 'rejected' || (results[0].status === 'fulfilled' && results[0].value.error)) {
                this.logger.warn('Failed to fetch clinics count: ' + JSON.stringify(results[0]));
            }
            if (results[1].status === 'rejected' || (results[1].status === 'fulfilled' && results[1].value.error)) {
                this.logger.warn('Failed to fetch patients count: ' + JSON.stringify(results[1]));
            }
            if (results[2].status === 'rejected' || (results[2].status === 'fulfilled' && results[2].value.error)) {
                this.logger.warn('Failed to fetch documents count: ' + JSON.stringify(results[2]));
            }

            this.analyticsCache = {
                total_clinics: total_clinics || 0,
                total_patients: total_patients || 0,
                total_files: total_files || 0
            };
            this.cacheExpiry = Date.now() + 5 * 60 * 1000; // 5 minutes TTL

            return {
                success: true,
                data: this.analyticsCache
            };
        } catch (error: any) {
            this.logger.error('GET /api/v1/superadmin/analytics', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Get('analytics/overview')
    async getAnalyticsOverview(@Query('period') period: string = 'month') {
        const supabase = this.supabaseService.getClient();
        try {
            const [clinicsRes, patientsRes, leadsRes, appointmentsRes] = await Promise.all([
                supabase.from('opdesk_clinics').select('id, name', { count: 'exact' }).eq('is_active', true),
                supabase.from('opdesk_sakhi_clinic_patients').select('id', { count: 'exact' }),
                supabase.from('opdesk_sakhi_clinic_leads').select('id, status, source, clinic_id'),
                supabase.from('opdesk_sakhi_clinic_appointments').select('id, clinic_id')
            ]);

            const clinicsData = clinicsRes.data || [];
            const leadsData = leadsRes.data || [];
            const appointmentsData = appointmentsRes.data || [];
            const totalLeads = leadsData.length;

            const global_lead_sources = leadsData.reduce((acc, lead) => {
                const src = lead.source || 'Unknown';
                acc[src] = (acc[src] || 0) + 1;
                return acc;
            }, {} as Record<string, number>);

            const convertedLeads = leadsData.filter(l => ['Converted', 'Won', 'Admitted', 'Patient', 'Converted - OPD'].includes(l.status)).length;
            const global_conversion_rate = totalLeads ? ((convertedLeads / totalLeads) * 100).toFixed(1) + '%' : '0%';

            const clinics_summary = clinicsData.map(c => {
                const clinicLeads = leadsData.filter(l => l.clinic_id === c.id);
                const clinicAppts = appointmentsData.filter(a => a.clinic_id === c.id);
                const clinicConverted = clinicLeads.filter(l => ['Converted', 'Won', 'Admitted', 'Patient', 'Converted - OPD'].includes(l.status)).length;
                return {
                    id: c.id,
                    name: c.name,
                    leads: clinicLeads.length,
                    appointments: clinicAppts.length,
                    conversion_rate: clinicLeads.length ? ((clinicConverted / clinicLeads.length) * 100).toFixed(1) + '%' : '0%'
                };
            });

            const data = {
                period,
                total_clinics: clinicsRes.count || 0,
                total_patients: patientsRes.count || 0,
                total_leads: totalLeads,
                total_appointments: appointmentsData.length,
                global_lead_sources,
                global_conversion_rate,
                leads_in_period: totalLeads,
                clinics_summary
            };

            return { success: true, data };
        } catch (error: any) {
            this.logger.error('GET /api/v1/superadmin/analytics/overview', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Get('clinics/:id/analytics')
    async getClinicAnalytics(@Param('id') id: string, @Query('period') period: string = 'month') {
        const supabase = this.supabaseService.getClient();
        try {
            const { data: clinic } = await supabase.from('opdesk_clinics').select('name').eq('id', id).single();
            if (!clinic) throw new HttpException({ success: false, error: 'Clinic not found' }, HttpStatus.NOT_FOUND);

            const [patientsRes, leadsRes, appointmentsRes, usersRes] = await Promise.all([
                supabase.from('opdesk_sakhi_clinic_patients').select('id', { count: 'exact' }).eq('clinic_id', id),
                supabase.from('opdesk_sakhi_clinic_leads').select('id, status, source').eq('clinic_id', id),
                supabase.from('opdesk_sakhi_clinic_appointments').select('id, source, appointment_type').eq('clinic_id', id),
                supabase.from('opdesk_sakhi_clinic_users').select('id', { count: 'exact' }).eq('clinic_id', id)
            ]);

            const leadsData = leadsRes.data || [];
            const appointmentsData = appointmentsRes.data || [];
            const totalLeads = leadsData.length;

            const lead_pipeline = leadsData.reduce((acc, lead) => {
                const stat = lead.status || 'New';
                acc[stat] = (acc[stat] || 0) + 1;
                return acc;
            }, {} as Record<string, number>);

            const lead_sources = leadsData.reduce((acc, lead) => {
                const src = lead.source || 'Unknown';
                acc[src] = (acc[src] || 0) + 1;
                return acc;
            }, {} as Record<string, number>);

            const appointment_sources = appointmentsData.reduce((acc, appt) => {
                const src = appt.source || appt.appointment_type || 'Unknown';
                acc[src] = (acc[src] || 0) + 1;
                return acc;
            }, {} as Record<string, number>);

            const convertedLeads = leadsData.filter(l => ['Converted', 'Won', 'Admitted', 'Patient', 'Converted - OPD'].includes(l.status)).length;
            const conversion_rate = totalLeads ? ((convertedLeads / totalLeads) * 100).toFixed(1) + '%' : '0%';

            const data = {
                clinic_id: id,
                clinic_name: clinic.name,
                period,
                overview: {
                    total_leads: totalLeads,
                    total_patients: patientsRes.count || 0,
                    total_appointments: appointmentsData.length,
                    total_staff: usersRes.count || 0
                },
                lead_pipeline,
                lead_sources,
                appointment_sources,
                conversion_rate,
                leads_in_period: totalLeads
            };

            return { success: true, data };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`GET /api/v1/superadmin/clinics/${id}/analytics`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Delete('clinics/:id')
    async deleteClinic(@Param('id') id: string) {
        const supabase = this.supabaseService.getClient();
        try {
            // 1. Soft delete all users belonging to this clinic
            const { error: usersError } = await supabase
                .from('opdesk_sakhi_clinic_users')
                .update({ is_active: false })
                .eq('clinic_id', id);
            
            if (usersError) throw usersError;

            // Also delete their clinic_staff assignments
            await supabase
                .from('opdesk_clinic_staff')
                .delete()
                .eq('clinic_id', id);

            // 2. Soft delete the clinic
            const { error: clinicError } = await supabase
                .from('opdesk_clinics')
                .update({ is_active: false })
                .eq('id', id);

            if (clinicError) throw clinicError;

            // Invalidate cache by triggering the background listener
            await this.eventsQueue.add(DFO_EVENTS.STAFF_UNASSIGNED, new StaffEvent(
                id, 'super_admin', { action: 'delete_clinic_clear_cache' }
            ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

            return { success: true, message: 'Clinic completely deleted' };
        } catch (error: any) {
            this.logger.error(`DELETE /api/v1/superadmin/clinics/${id}`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Get('demo-requests')
    async listDemoRequests(@Query('status') status?: string) {
        const supabase = this.supabaseService.getClient();
        try {
            let query = supabase
                .from('opdesk_sakhi_clinic_demo_requests')
                .select('*')
                .order('created_at', { ascending: false });

            if (status) {
                query = query.eq('status', status);
            }

            const { data, error } = await query;
            if (error) throw error;

            return { success: true, data: data || [] };
        } catch (error: any) {
            this.logger.error('GET /api/v1/superadmin/demo-requests', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Patch('demo-requests/:id')
    async updateDemoRequestStatus(@Param('id') id: string, @Body() body: { status?: string; notes?: string; assigned_to?: string }) {
        const supabase = this.supabaseService.getClient();
        try {
            const updatePayload: any = { updated_at: new Date().toISOString() };
            if (body.status) updatePayload.status = body.status;
            if (body.notes) updatePayload.notes = body.notes;
            if (body.assigned_to) updatePayload.assigned_to = body.assigned_to;

            const { data, error } = await supabase
                .from('opdesk_sakhi_clinic_demo_requests')
                .update(updatePayload)
                .eq('id', id)
                .select()
                .single();

            if (error) throw error;

            return { success: true, data };
        } catch (error: any) {
            this.logger.error(`PATCH /api/v1/superadmin/demo-requests/${id}`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    // ------------------------------------------------------------------
    // Multi-Branch Organization Management
    // ------------------------------------------------------------------

    @Get('organizations')
    async listOrganizations() {
        const supabase = this.supabaseService.getClient();
        try {
            const [{ data: orgs, error: orgsErr }, { data: clinics, error: clinicsErr }, { data: allUsers, error: usersErr }] = await Promise.all([
                supabase.from('opdesk_organizations').select('id, name, is_active, created_at').order('created_at', { ascending: true }),
                supabase.from('opdesk_clinics').select('id, name, branch_code, specialty, is_active, organization_id, created_at').order('created_at', { ascending: true }),
                supabase.from('opdesk_sakhi_clinic_users').select('id, email, role, first_name, last_name, clinic_id, organization_id, is_org_admin, is_clinic_admin, is_active').eq('is_super_admin', false),
            ]);
            if (orgsErr) throw orgsErr;
            if (clinicsErr) throw clinicsErr;
            if (usersErr) throw usersErr;

            const formatUser = (u: any) => ({
                id: u.id,
                email: u.email,
                role: u.role,
                name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email.split('@')[0],
                clinic_id: u.clinic_id,
                is_org_admin: !!u.is_org_admin,
                is_clinic_admin: !!u.is_clinic_admin,
                is_active: u.is_active !== false,
            });

            const result = (orgs || []).map((org: any) => {
                const orgUsers = (allUsers || []).filter((u: any) => u.organization_id === org.id).map(formatUser);
                return {
                    ...org,
                    branches: (clinics || []).filter((c: any) => c.organization_id === org.id),
                    org_admins: orgUsers.filter((u: any) => u.is_org_admin),
                    users: orgUsers,
                    users_count: orgUsers.length,
                };
            });

            return { success: true, data: result };
        } catch (error: any) {
            this.logger.error('GET /api/v1/superadmin/organizations', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('organizations')
    async createOrganization(@Body() body: { name?: string }) {
        const name = (body?.name || '').trim();
        if (!name) {
            throw new HttpException({ success: false, error: 'Organization name is required' }, HttpStatus.BAD_REQUEST);
        }
        const supabase = this.supabaseService.getClient();
        try {
            const { data, error } = await supabase
                .from('opdesk_organizations')
                .insert([{ name, is_active: true }])
                .select('id, name, is_active, created_at')
                .single();
            if (error) throw error;
            return { success: true, data };
        } catch (error: any) {
            this.logger.error('POST /api/v1/superadmin/organizations', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('organizations/:orgId/branches')
    async createBranch(
        @Param('orgId') orgId: string,
        @Body() body: { name?: string; branch_code?: string; specialty?: string; address?: string; contact_phone?: string; contact_email?: string },
    ) {
        const name = (body?.name || '').trim();
        const branch_code = (body?.branch_code || '').trim().toUpperCase();
        if (!name || !branch_code) {
            throw new HttpException({ success: false, error: 'Branch name and branch_code are required' }, HttpStatus.BAD_REQUEST);
        }
        const supabase = this.supabaseService.getClient();
        try {
            const { data: org, error: orgErr } = await supabase
                .from('opdesk_organizations')
                .select('id, name, is_active')
                .eq('id', orgId)
                .maybeSingle();
            if (orgErr) throw orgErr;
            if (!org) {
                throw new HttpException({ success: false, error: 'Organization not found' }, HttpStatus.NOT_FOUND);
            }

            const { data: branch, error: insErr } = await supabase
                .from('opdesk_clinics')
                .insert([{
                    organization_id: orgId,
                    name,
                    branch_code,
                    specialty: body?.specialty || 'IVF',
                    address: body?.address || null,
                    contact_phone: body?.contact_phone || null,
                    contact_email: body?.contact_email || null,
                    is_active: true,
                }])
                .select('id, name, branch_code, specialty, organization_id, is_active, created_at')
                .single();

            if (insErr) {
                if (insErr.code === '23505') {
                    throw new HttpException({ success: false, error: `branch_code "${branch_code}" already exists in this organization.` }, HttpStatus.CONFLICT);
                }
                throw insErr;
            }
            return { success: true, data: branch };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`POST /api/v1/superadmin/organizations/${orgId}/branches`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('organizations/:orgId/org-admin')
    async createOrAssignOrgAdmin(
        @Param('orgId') orgId: string,
        @Body() body: { email?: string; password?: string; first_name?: string; last_name?: string; role?: string; clinic_id?: string },
    ) {
        const email = (body?.email || '').trim().toLowerCase();
        if (!email) {
            throw new HttpException({ success: false, error: 'email is required' }, HttpStatus.BAD_REQUEST);
        }
        const role = body?.role === 'Doctor' ? 'Doctor' : 'Admin';
        const supabase = this.supabaseService.getClient();
        try {
            const { data: org, error: orgErr } = await supabase
                .from('opdesk_organizations')
                .select('id, name')
                .eq('id', orgId)
                .maybeSingle();
            if (orgErr) throw orgErr;
            if (!org) {
                throw new HttpException({ success: false, error: 'Organization not found' }, HttpStatus.NOT_FOUND);
            }

            // Pick target clinic_id inside this org (provided or earliest active branch)
            let clinicId = body?.clinic_id || null;
            if (clinicId) {
                const { data: clinic } = await supabase
                    .from('opdesk_clinics')
                    .select('id')
                    .eq('id', clinicId)
                    .eq('organization_id', orgId)
                    .maybeSingle();
                if (!clinic) {
                    throw new HttpException({ success: false, error: 'Target clinic_id does not belong to this organization' }, HttpStatus.BAD_REQUEST);
                }
            } else {
                const { data: firstBranch } = await supabase
                    .from('opdesk_clinics')
                    .select('id')
                    .eq('organization_id', orgId)
                    .eq('is_active', true)
                    .order('created_at', { ascending: true })
                    .limit(1)
                    .maybeSingle();
                clinicId = firstBranch?.id || null;
            }

            // Check if user already exists
            const { data: existing } = await supabase
                .from('opdesk_sakhi_clinic_users')
                .select('id, email, organization_id, clinic_id, role')
                .eq('email', email)
                .maybeSingle();

            if (existing) {
                if (existing.organization_id && existing.organization_id !== orgId) {
                    throw new HttpException({ success: false, error: 'Email already belongs to a different organization' }, HttpStatus.CONFLICT);
                }
                const { data: updated, error: updErr } = await supabase
                    .from('opdesk_sakhi_clinic_users')
                    .update({ is_org_admin: true, organization_id: orgId, is_active: true })
                    .eq('id', existing.id)
                    .select('id, email, role, first_name, last_name, clinic_id, organization_id, is_org_admin')
                    .single();
                if (updErr) throw updErr;
                return { success: true, message: 'Existing user promoted to Org Admin', data: updated };
            }

            if (!body?.password || !body?.first_name) {
                throw new HttpException({ success: false, error: 'first_name and password are required when creating a new Org Admin' }, HttpStatus.BAD_REQUEST);
            }

            const password_hash = await bcrypt.hash(body.password, 10);
            const { data: created, error: insErr } = await supabase
                .from('opdesk_sakhi_clinic_users')
                .insert([{
                    email,
                    password_hash,
                    first_name: body.first_name.trim(),
                    last_name: body.last_name?.trim() || null,
                    role,
                    clinic_id: clinicId,
                    organization_id: orgId,
                    is_org_admin: true,
                    is_clinic_admin: false,
                    is_super_admin: false,
                    is_active: true,
                }])
                .select('id, email, role, first_name, last_name, clinic_id, organization_id, is_org_admin')
                .single();

            if (insErr) throw insErr;

            if (clinicId) {
                await supabase.from('opdesk_clinic_staff').upsert({
                    user_id: created.id,
                    clinic_id: clinicId,
                    role,
                    is_active: true,
                }, { onConflict: 'user_id, clinic_id' });
            }

            return { success: true, message: 'Org Admin created successfully', data: created };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`POST /api/v1/superadmin/organizations/${orgId}/org-admin`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }
}
