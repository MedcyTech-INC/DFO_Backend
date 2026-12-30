import { Body, Controller, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { V2AuthGuard, V2UserContext } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanText, isUuid, resolveClinicScope } from '../v2-excel.helper';

const ALLOWED_ROLES = ['Doctor', 'Nurse', 'Front Desk', 'Receptionist', 'CRO', 'Cashier', 'Admin'];

function isStaffAdmin(user: V2UserContext): boolean {
    const role = String(user?.role || '').trim().toLowerCase();
    return Boolean(user?.is_org_admin || user?.is_clinic_admin || role === 'admin');
}

@Controller('api/v2/staff')
@UseGuards(V2AuthGuard)
export class V2StaffController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    private assertAdmin(user: V2UserContext) {
        if (!isStaffAdmin(user)) {
            throw new HttpException(
                { success: false, error: 'Forbidden: Only Org Admin or Clinic Admin can manage team & staff.' },
                HttpStatus.FORBIDDEN,
            );
        }
    }

    private normalizeRole(raw: any): string {
        const val = cleanText(raw) || 'Front Desk';
        const matched = ALLOWED_ROLES.find((r) => r.toLowerCase() === val.toLowerCase());
        if (!matched) {
            throw new HttpException(
                { success: false, error: `Invalid role "${val}". Allowed: ${ALLOWED_ROLES.join(', ')}` },
                HttpStatus.BAD_REQUEST,
            );
        }
        return matched;
    }

    @Get()
    async list(
        @Req() req: any,
        @Query('clinic_id') clinicIdParam?: string,
        @Query('role') roleFilter?: string,
        @Query('search') search?: string,
    ) {
        const v2User: V2UserContext = req.v2User;
        this.assertAdmin(v2User);

        const supabase = this.supabaseService.getClient();
        const { clinicIds, organizationId } = await resolveClinicScope(supabase, v2User);
        if (clinicIds.length === 0) return { success: true, data: [], clinics: [], total: 0 };

        const { data: clinicsData } = await supabase
            .from('opdesk_clinics')
            .select('id, name, branch_code')
            .in('id', clinicIds)
            .order('name', { ascending: true });

        const clinics = clinicsData || [];
        const clinicMap = new Map<string, string>();
        for (const c of clinics) {
            clinicMap.set(c.id, c.branch_code ? `${c.name} (${c.branch_code})` : c.name);
        }

        const scopedClinicIds = v2User.is_org_admin
            ? (isUuid(clinicIdParam) && clinicIds.includes(clinicIdParam) ? [clinicIdParam] : clinicIds)
            : (v2User.clinic_id ? [v2User.clinic_id] : clinicIds);

        let query = supabase
            .from('opdesk_sakhi_clinic_users')
            .select('id, email, first_name, last_name, phone_number, role, specialization, department, clinic_id, organization_id, is_clinic_admin, is_org_admin, is_active, created_at')
            .in('clinic_id', scopedClinicIds)
            .order('role', { ascending: true })
            .order('first_name', { ascending: true });

        if (organizationId) {
            query = query.eq('organization_id', organizationId);
        }
        if (roleFilter?.trim()) {
            query = query.ilike('role', `%${roleFilter.trim()}%`);
        }
        if (search?.trim()) {
            const s = search.trim();
            query = query.or(`first_name.ilike.%${s}%,last_name.ilike.%${s}%,email.ilike.%${s}%,specialization.ilike.%${s}%`);
        }

        const { data, error } = await query;
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const rows = (data || []).map((u: any) => ({
            ...u,
            branch_name: u.clinic_id ? clinicMap.get(u.clinic_id) || '' : '',
        }));

        return { success: true, data: rows, clinics, total: rows.length };
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const v2User: V2UserContext = req.v2User;
        this.assertAdmin(v2User);

        const supabase = this.supabaseService.getClient();
        const { clinicId, clinicIds, organizationId } = await resolveClinicScope(supabase, v2User);

        const firstName = cleanText(body?.first_name);
        if (!firstName) {
            throw new HttpException({ success: false, error: 'First Name is required.' }, HttpStatus.BAD_REQUEST);
        }

        const email = cleanText(body?.email)?.toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            throw new HttpException({ success: false, error: 'Valid email address is required.' }, HttpStatus.BAD_REQUEST);
        }

        const password = String(body?.password || '');
        if (password.length < 6) {
            throw new HttpException({ success: false, error: 'Password must be at least 6 characters.' }, HttpStatus.BAD_REQUEST);
        }

        const role = this.normalizeRole(body?.role);

        const targetClinicId = v2User.is_org_admin
            ? (isUuid(body?.clinic_id) && clinicIds.includes(body.clinic_id) ? body.clinic_id : clinicId)
            : (v2User.clinic_id || clinicId);

        if (!targetClinicId) {
            throw new HttpException({ success: false, error: 'Target branch (clinic_id) is required.' }, HttpStatus.BAD_REQUEST);
        }

        const phoneRaw = cleanText(body?.phone_number);
        let phoneNumber: string | null = null;
        if (phoneRaw) {
            const digits = phoneRaw.replace(/\D/g, '').slice(-10);
            if (digits.length !== 10 || /^0+$/.test(digits)) {
                throw new HttpException({ success: false, error: 'Phone number must be 10 valid digits.' }, HttpStatus.BAD_REQUEST);
            }
            phoneNumber = digits;
        }

        const { data: existingEmail } = await supabase
            .from('opdesk_sakhi_clinic_users')
            .select('id')
            .ilike('email', email)
            .maybeSingle();

        if (existingEmail) {
            throw new HttpException({ success: false, error: `User with email "${email}" already exists.` }, HttpStatus.CONFLICT);
        }

        const password_hash = await bcrypt.hash(password, 10);

        const payload = {
            email,
            password_hash,
            first_name: firstName,
            last_name: cleanText(body?.last_name),
            phone_number: phoneNumber,
            role,
            specialization: cleanText(body?.specialization),
            department: cleanText(body?.department),
            clinic_id: targetClinicId,
            organization_id: organizationId,
            is_clinic_admin: role === 'Admin',
            is_org_admin: false,
            is_active: body?.is_active !== false,
        };

        const { data, error } = await supabase
            .from('opdesk_sakhi_clinic_users')
            .insert([payload])
            .select('id, email, first_name, last_name, phone_number, role, specialization, department, clinic_id, organization_id, is_clinic_admin, is_org_admin, is_active, created_at')
            .single();

        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Patch(':id')
    async update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid user id' }, HttpStatus.BAD_REQUEST);
        const v2User: V2UserContext = req.v2User;
        this.assertAdmin(v2User);

        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, v2User);

        const { data: target, error: fetchErr } = await supabase
            .from('opdesk_sakhi_clinic_users')
            .select('id, clinic_id, is_org_admin, is_clinic_admin')
            .eq('id', id)
            .maybeSingle();

        if (fetchErr || !target) {
            throw new HttpException({ success: false, error: 'Staff user not found' }, HttpStatus.NOT_FOUND);
        }

        if (!clinicIds.includes(target.clinic_id)) {
            throw new HttpException({ success: false, error: 'Forbidden: User belongs to another organization/branch.' }, HttpStatus.FORBIDDEN);
        }
        if (!v2User.is_org_admin && target.clinic_id !== v2User.clinic_id) {
            throw new HttpException({ success: false, error: 'Forbidden: Clinic Admin can only edit staff in their own branch.' }, HttpStatus.FORBIDDEN);
        }
        if (!v2User.is_org_admin && target.is_org_admin) {
            throw new HttpException({ success: false, error: 'Forbidden: Clinic Admin cannot modify an Org Admin.' }, HttpStatus.FORBIDDEN);
        }
        if (id === v2User.id && body?.is_active === false) {
            throw new HttpException({ success: false, error: 'You cannot deactivate your own account.' }, HttpStatus.BAD_REQUEST);
        }

        const patch: Record<string, any> = {};
        if (body.first_name !== undefined) {
            const fn = cleanText(body.first_name);
            if (!fn) throw new HttpException({ success: false, error: 'First Name cannot be empty.' }, HttpStatus.BAD_REQUEST);
            patch.first_name = fn;
        }
        if (body.last_name !== undefined) patch.last_name = cleanText(body.last_name);
        if (body.phone_number !== undefined) {
            const raw = cleanText(body.phone_number);
            if (!raw) {
                patch.phone_number = null;
            } else {
                const digits = raw.replace(/\D/g, '').slice(-10);
                if (digits.length !== 10 || /^0+$/.test(digits)) {
                    throw new HttpException({ success: false, error: 'Phone number must be 10 valid digits.' }, HttpStatus.BAD_REQUEST);
                }
                patch.phone_number = digits;
            }
        }
        if (body.role !== undefined) {
            const nextRole = this.normalizeRole(body.role);
            patch.role = nextRole;
            if (!target.is_org_admin) {
                patch.is_clinic_admin = nextRole === 'Admin';
            }
        }
        if (body.specialization !== undefined) patch.specialization = cleanText(body.specialization);
        if (body.department !== undefined) patch.department = cleanText(body.department);
        if (body.clinic_id !== undefined && v2User.is_org_admin) {
            if (!isUuid(body.clinic_id) || !clinicIds.includes(body.clinic_id)) {
                throw new HttpException({ success: false, error: 'Invalid target branch.' }, HttpStatus.BAD_REQUEST);
            }
            patch.clinic_id = body.clinic_id;
        }
        if (body.is_active !== undefined) patch.is_active = Boolean(body.is_active);
        if (body.password !== undefined && String(body.password).length > 0) {
            if (String(body.password).length < 6) {
                throw new HttpException({ success: false, error: 'Password must be at least 6 characters.' }, HttpStatus.BAD_REQUEST);
            }
            patch.password_hash = await bcrypt.hash(String(body.password), 10);
        }

        const { data, error } = await supabase
            .from('opdesk_sakhi_clinic_users')
            .update(patch)
            .eq('id', id)
            .select('id, email, first_name, last_name, phone_number, role, specialization, department, clinic_id, organization_id, is_clinic_admin, is_org_admin, is_active, created_at')
            .single();

        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }
}
