import { Controller, Get, Post, Patch, Param, Body, HttpException, HttpStatus, UseGuards, Logger } from '@nestjs/common';
import { ClinicsSupabaseService } from '../services/clinics-supabase.service';
import { TenantContext } from '../../../infrastructure/context/tenant.context';
import { ClinicsAuthGuard } from '../guards/clinics-auth.guard';

@Controller('api/v1/clinics')
@UseGuards(ClinicsAuthGuard)
export class ClinicsController {
    private readonly logger = new Logger(ClinicsController.name);

    constructor(
        private readonly supabaseService: ClinicsSupabaseService
    ) {}

    @Get('doctors')
    async getDoctors() {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();

        try {
            const { data: staffRows } = await supabase
                .from('opdesk_clinic_staff')
                .select('user_id')
                .eq('clinic_id', clinic_id)
                .eq('is_active', true);

            const staffIds = (staffRows || []).map((r: any) => r.user_id).filter(Boolean);
            let query = supabase
                .from('opdesk_sakhi_clinic_users')
                .select('id, first_name, last_name, specialization, role')
                .eq('is_active', true)
                .in('role', ['Doctor', 'Superadmin', 'Admin'])
                .order('first_name');

            if (staffIds.length > 0) {
                query = query.or(`clinic_id.eq.${clinic_id},id.in.(${staffIds.join(',')})`);
            } else {
                query = query.eq('clinic_id', clinic_id);
            }

            const { data, error } = await query;
            if (error) throw error;
            
            const mappedData = (data || []).map(d => ({
                ...d,
                name: `${d.first_name || ''} ${d.last_name || ''}`.trim()
            }));
            
            return { success: true, data: mappedData };
        } catch (error: any) {
            this.logger.error('GET /api/v1/clinics/doctors', error);
            throw new HttpException({ success: false, error: 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    // Decoupled feature-flagged Org Admin branch creation.
    // Set ALLOW_ORG_ADMIN_BRANCH_CREATION=false in .env to disable instantly.
    @Get('branches/capabilities')
    getBranchCapabilities() {
        const enabled = process.env.ALLOW_ORG_ADMIN_BRANCH_CREATION === 'true';
        return {
            success: true,
            data: {
                can_create_branch: enabled && TenantContext.isOrgAdmin() && !!TenantContext.getOrganizationId(),
            },
        };
    }

    @Get('branches')
    async listOrgBranches() {
        const orgId = TenantContext.getOrganizationId();
        if (!TenantContext.isOrgAdmin() || !orgId) {
            throw new HttpException(
                { success: false, error: 'Access Denied: Only Org Admins can view all organization branches.' },
                HttpStatus.FORBIDDEN,
            );
        }
        const supabase = this.supabaseService.getClient();
        try {
            const { data, error } = await supabase
                .from('opdesk_clinics')
                .select('id, name, branch_code, specialty, address, contact_phone, contact_email, is_active, created_at')
                .eq('organization_id', orgId)
                .order('created_at', { ascending: true });
            if (error) throw error;
            return { success: true, data: data || [] };
        } catch (error: any) {
            this.logger.error('GET /api/v1/clinics/branches', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Patch('branches/:id')
    async updateBranch(
        @Param('id') id: string,
        @Body() body: { name?: string; branch_code?: string; specialty?: string; address?: string; contact_phone?: string; contact_email?: string },
    ) {
        const orgId = TenantContext.getOrganizationId();
        if (!TenantContext.isOrgAdmin() || !orgId) {
            throw new HttpException(
                { success: false, error: 'Access Denied: Only Org Admins can edit branch details.' },
                HttpStatus.FORBIDDEN,
            );
        }

        const updatePayload: Record<string, any> = { updated_at: new Date().toISOString() };
        if (body?.name !== undefined) {
            const trimmed = body.name.trim();
            if (!trimmed) throw new HttpException({ success: false, error: 'Branch name cannot be empty' }, HttpStatus.BAD_REQUEST);
            updatePayload.name = trimmed;
        }
        if (body?.branch_code !== undefined) {
            const code = body.branch_code.trim().toUpperCase();
            if (!code) throw new HttpException({ success: false, error: 'branch_code cannot be empty' }, HttpStatus.BAD_REQUEST);
            updatePayload.branch_code = code;
        }
        if (body?.specialty !== undefined) updatePayload.specialty = body.specialty;
        if (body?.address !== undefined) updatePayload.address = body.address?.trim() || null;
        if (body?.contact_phone !== undefined) updatePayload.contact_phone = body.contact_phone?.trim() || null;
        if (body?.contact_email !== undefined) updatePayload.contact_email = body.contact_email?.trim() || null;

        const supabase = this.supabaseService.getClient();
        try {
            const { data: branch, error } = await supabase
                .from('opdesk_clinics')
                .update(updatePayload)
                .eq('id', id)
                .eq('organization_id', orgId)
                .select('id, name, branch_code, specialty, address, contact_phone, contact_email, is_active, created_at')
                .single();

            if (error) {
                if (error.code === '23505') {
                    throw new HttpException({ success: false, error: `branch_code "${updatePayload.branch_code}" already exists in this organization.` }, HttpStatus.CONFLICT);
                }
                if (error.code === 'PGRST116') {
                    throw new HttpException({ success: false, error: 'Branch not found in your organization' }, HttpStatus.NOT_FOUND);
                }
                throw error;
            }

            const { data: allOrgBranches } = await supabase
                .from('opdesk_clinics')
                .select('id, name, branch_code, specialty, is_active, created_at')
                .eq('organization_id', orgId)
                .eq('is_active', true)
                .order('created_at', { ascending: true });

            const branches = (allOrgBranches || []).map((c: any, idx: number) => ({
                clinic_id: c.id,
                name: c.name,
                branch_code: c.branch_code || null,
                specialty: c.specialty || null,
                is_default: idx === 0,
            }));

            return { success: true, data: { branch, branches } };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`PATCH /api/v1/clinics/branches/${id}`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('branches')
    async createBranch(@Body() body: { name?: string; branch_code?: string; specialty?: string; address?: string; contact_phone?: string; contact_email?: string }) {
        if (process.env.ALLOW_ORG_ADMIN_BRANCH_CREATION !== 'true') {
            throw new HttpException(
                { success: false, error: 'Branch creation is managed by your platform administrator.' },
                HttpStatus.FORBIDDEN,
            );
        }
        const orgId = TenantContext.getOrganizationId();
        if (!TenantContext.isOrgAdmin() || !orgId) {
            throw new HttpException(
                { success: false, error: 'Access Denied: Only Org Admins can create branches.' },
                HttpStatus.FORBIDDEN,
            );
        }

        const name = (body?.name || '').trim();
        const branch_code = (body?.branch_code || '').trim().toUpperCase();
        if (!name || !branch_code) {
            throw new HttpException({ success: false, error: 'Branch name and branch_code are required' }, HttpStatus.BAD_REQUEST);
        }

        const supabase = this.supabaseService.getClient();
        try {
            const { data: branch, error } = await supabase
                .from('opdesk_clinics')
                .insert([{
                    organization_id: orgId,
                    name,
                    branch_code,
                    specialty: body?.specialty || 'IVF',
                    address: body?.address?.trim() || null,
                    contact_phone: body?.contact_phone?.trim() || null,
                    contact_email: body?.contact_email?.trim() || null,
                    is_active: true,
                }])
                .select('id, name, branch_code, specialty, organization_id, is_active, created_at')
                .single();

            if (error) {
                if (error.code === '23505') {
                    throw new HttpException({ success: false, error: `branch_code "${branch_code}" already exists in this organization.` }, HttpStatus.CONFLICT);
                }
                throw error;
            }

            const { data: allOrgBranches } = await supabase
                .from('opdesk_clinics')
                .select('id, name, branch_code, specialty, is_active, created_at')
                .eq('organization_id', orgId)
                .eq('is_active', true)
                .order('created_at', { ascending: true });

            const branches = (allOrgBranches || []).map((c: any, idx: number) => ({
                clinic_id: c.id,
                name: c.name,
                branch_code: c.branch_code || null,
                specialty: c.specialty || null,
                is_default: idx === 0,
            }));

            return { success: true, data: { branch, branches } };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error('POST /api/v1/clinics/branches', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }
}
