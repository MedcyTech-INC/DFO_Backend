import { Controller, Get, Post, Patch, Param, Query, Body, UseGuards, Res, Logger, HttpException, HttpStatus } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { DFO_EVENTS } from '../../../infrastructure/events/event-constants';
import { LeadEvent, PatientEvent } from '../../../infrastructure/events/event-payloads';
import * as bcrypt from 'bcrypt';
import { Response } from 'express';
import { ClinicsSupabaseService } from '../services/clinics-supabase.service';
import { ClinicsUtilsService } from '../services/clinics-utils.service';
import { ClinicsEncryptionService } from '../services/clinics-encryption.service';
import { TenantContext } from '../../../infrastructure/context/tenant.context';
import { ClinicsAuthGuard } from '../guards/clinics-auth.guard';
import { HierarchicalRolesGuard } from '../guards/hierarchical-roles.guard';
import { MinRoleTier } from '../../../infrastructure/security/role-tier.decorator';
import { isValidPhoneNumber, formatPhoneNumber } from '../../../common/validators/phone.validator';
import { COLUMN_MAPPINGS, VALID_STATUSES, SOURCE_VALUES, normalizeStatus, looksLikeSource, looksLikeStatus, normalizeLead } from '../helpers/leads.helpers';

@Controller('api/leads')
@UseGuards(ClinicsAuthGuard)
export class LeadsController {
    private readonly logger = new Logger(LeadsController.name);

    constructor(
        private readonly supabaseService: ClinicsSupabaseService,
        private readonly utils: ClinicsUtilsService,
        private readonly encryption: ClinicsEncryptionService,
        @InjectQueue('dfo_events_queue') private readonly eventsQueue: Queue,
    ) {}

    @Get()
    async list(
        @Query('page') page = '1', @Query('limit') limit = '20',
        @Query('phone') phone?: string, @Query('status') status?: string, @Query('q') q?: string,
        @Query('scope') scope?: string,
    ) {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id && !TenantContext.isOrgAdmin()) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

        const supabase = this.supabaseService.getClient();
        const { ids: orgIds, branchMap } = await this.utils.getOrgClinicScope(supabase);
        let allowedClinicIds: string[] = clinic_id ? [clinic_id] : [];
        if (scope === 'org' && TenantContext.isOrgAdmin() && orgIds.length > 0) {
            allowedClinicIds = orgIds;
        }

        const pageNum = Number(page);
        const limitNum = Number(limit);
        const from = (pageNum - 1) * limitNum;
        const to = from + limitNum - 1;
        try {
            let query = supabase.from('opdesk_sakhi_clinic_leads')
                .select('*', { count: 'exact' })
                .order('date_added', { ascending: false })
                .range(from, to);

            if (allowedClinicIds.length === 1) {
                query = query.eq('clinic_id', allowedClinicIds[0]);
            } else if (allowedClinicIds.length > 1) {
                query = query.in('clinic_id', allowedClinicIds);
            }

            if (phone) query = query.eq('phone', phone);
            else if (status) query = query.eq('status', status);
            else if (q) {
                const safeQ = q.replace(/[,\.()"]/g, '');
                query = query.or(`name.ilike.%${safeQ}%,phone.ilike.%${safeQ}%`);
            }
            
            const { data, error, count } = await query;
            if (error) throw error;
            const decryptedData = data?.map(lead => ({
                ...lead,
                branch_code: branchMap[lead.clinic_id]?.branch_code || null,
                branch_name: branchMap[lead.clinic_id]?.name || null,
                problem: this.encryption.decrypt(lead.problem),
                treatment_suggested: this.encryption.decrypt(lead.treatment_suggested),
                treatment_doctor: this.encryption.decrypt(lead.treatment_doctor)
            }));
            return { success: true, data: { items: decryptedData ?? [], pagination: { page: pageNum, limit: limitNum, total: count ?? data?.length ?? 0 } } };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error('GET /api/leads', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post()
    async create(@Body() rawBody: any) {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

        const supabase = this.supabaseService.getClient();
        const tv = this.utils.toValue.bind(this.utils);
        try {
            const body = normalizeLead(rawBody);
            const name = tv(body.name); const rawPhone = tv(body.phone);
            if (!name || !rawPhone) throw new HttpException({ success: false, error: 'name and phone are required' }, HttpStatus.BAD_REQUEST);
            
            if (!isValidPhoneNumber(String(rawPhone).trim())) {
                throw new HttpException({ success: false, error: 'Invalid phone number format' }, HttpStatus.BAD_REQUEST);
            }
            
            const phone = formatPhoneNumber(String(rawPhone).trim());

            const rawAltPhone = tv(body.alternate_phone);
            let alternate_phone: string | null = null;
            if (rawAltPhone) {
                if (!isValidPhoneNumber(String(rawAltPhone).trim())) {
                    throw new HttpException({ success: false, error: 'Invalid alternate phone number format' }, HttpStatus.BAD_REQUEST);
                }
                alternate_phone = formatPhoneNumber(String(rawAltPhone).trim());
            }

            const rawAge = tv(body.age);
            let age: string | null = null;
            if (rawAge !== undefined && rawAge !== null && rawAge !== '') {
                const parsedAge = parseInt(rawAge, 10);
                if (isNaN(parsedAge) || parsedAge < 0 || parsedAge > 120) {
                    throw new HttpException({ success: false, error: 'Age must be a valid number between 0 and 120' }, HttpStatus.BAD_REQUEST);
                }
                age = parsedAge.toString();
            }

            const payload = this.utils.sanitizePayload({
                name, phone, date_added: tv(body.date_added), status: normalizeStatus(tv(body.status)),
                age, gender: tv(body.gender), source: tv(body.source), inquiry: tv(body.inquiry),
                problem: this.encryption.encrypt(tv(body.problem)), treatment_doctor: this.encryption.encrypt(tv(body.treatment_doctor)),
                treatment_suggested: this.encryption.encrypt(tv(body.treatment_suggested)),
                assigned_to_user_id: tv(body.assigned_to_user_id), guardian_name: tv(body.guardian_name),
                guardian_age: tv(body.guardian_age), location: tv(body.location),
                alternate_phone, referral_required: tv(body.referral_required),
                clinic_id,
            });
            const { data, error } = await supabase.from('opdesk_sakhi_clinic_leads').insert(payload).select().single();
            if (error) throw error;
            
            const actor_id = TenantContext.getUserId();
            await this.eventsQueue.add(DFO_EVENTS.LEAD_CREATED, new LeadEvent(
                clinic_id, actor_id, data.id, { action: 'create_lead' }
            ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });


            return { success: true, data };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error('POST /api/leads', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Get('export')
    async exportCsv(@Query('phone') phone?: string, @Query('status') status?: string, @Query('q') q?: string, @Res() res?: Response) {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

        // RBAC Enforcement: Must be a clinic admin
        if (!TenantContext.getState()?.is_clinic_admin && !TenantContext.isSuperAdmin()) {
            throw new HttpException({ success: false, error: 'Only Clinic Admins can export leads' }, HttpStatus.FORBIDDEN);
        }

        const supabase = this.supabaseService.getClient();
        try {
            let query = supabase.from('opdesk_sakhi_clinic_leads')
                .select('*')
                .eq('clinic_id', clinic_id)
                .order('date_added', { ascending: false });

            if (phone) query = query.eq('phone', phone);
            else if (status) query = query.eq('status', status);
            else if (q) {
                const safeQ = q.replace(/[,\.()"]/g, '');
                query = query.or(`name.ilike.%${safeQ}%,phone.ilike.%${safeQ}%`);
            }
            const { data, error } = await query;
            if (error) throw error;
            const leads = data?.map(lead => ({ ...lead, problem: this.encryption.decrypt(lead.problem), treatment_suggested: this.encryption.decrypt(lead.treatment_suggested), treatment_doctor: this.encryption.decrypt(lead.treatment_doctor) })) || [];
            const columns = [{ header: 'Name', key: 'name' }, { header: 'Phone', key: 'phone' }, { header: 'Status', key: 'status' }, { header: 'Date Added', key: 'date_added' }, { header: 'Age', key: 'age' }, { header: 'Gender', key: 'gender' }, { header: 'Source', key: 'source' }, { header: 'Inquiry', key: 'inquiry' }, { header: 'Problem', key: 'problem' }, { header: 'Treatment Doctor', key: 'treatment_doctor' }, { header: 'Treatment Suggested', key: 'treatment_suggested' }, { header: 'Assigned User ID', key: 'assigned_to_user_id' }];
            const escapeCsv = (field: any) => { if (field === null || field === undefined) return ''; const s = String(field); if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) return `"${s.replace(/"/g, '""')}"`; return s; };
            const headerRow = columns.map(c => escapeCsv(c.header)).join(',');
            const rows = leads.map(lead => columns.map(c => escapeCsv((lead as any)[c.key])).join(','));
            const csvContent = [headerRow, ...rows].join('\n');
            res!.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="leads_export.csv"' });
            res!.send(csvContent);
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error('GET /api/leads/export', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('bulk')
    async bulkCreate(@Body() body: any) {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

        const supabase = this.supabaseService.getClient();
        const tv = this.utils.toValue.bind(this.utils);
        try {
            const clinic_id = TenantContext.getClinicId() || '';
            const leads = body.leads;

            if (!Array.isArray(leads)) throw new HttpException({ success: false, error: 'leads must be an array' }, HttpStatus.BAD_REQUEST);
            const errors: any[] = [];
            const validLeadsToInsert: any[] = [];
            const normalizedLeads = leads.map((lead: Record<string, any>) => normalizeLead(lead));
            const phonesForCheck = normalizedLeads.map(l => tv(l.phone)).filter((p: any): p is string => !!p);
            let existingPhones = new Set<string>();
            if (phonesForCheck.length > 0) {
                const { data: existingData, error: checkError } = await supabase
                    .from('opdesk_sakhi_clinic_leads')
                    .select('phone')
                    .eq('clinic_id', clinic_id)
                    .in('phone', phonesForCheck);
                if (checkError) throw checkError;
                if (existingData) existingData.forEach(row => existingPhones.add(row.phone));
            }
            for (const lead of normalizedLeads) {
                const rawPhone = tv(lead.phone); const name = tv(lead.name);
                if (!name || !rawPhone) { errors.push({ phone: rawPhone || 'N/A', name: name || 'N/A', reason: 'Missing name or phone' }); continue; }
                if (!isValidPhoneNumber(rawPhone)) { errors.push({ phone: rawPhone, name, reason: 'Invalid phone number format' }); continue; }
                const phone = formatPhoneNumber(rawPhone);
                if (existingPhones.has(phone)) { errors.push({ phone, name, reason: 'Duplicate - already exists in database' }); continue; }
                if (validLeadsToInsert.find(l => l.phone === phone)) { errors.push({ phone, name, reason: 'Duplicate in batch' }); continue; }
                validLeadsToInsert.push(this.utils.sanitizePayload({
                    clinic_id,
                    name, phone, status: normalizeStatus(tv(lead.status)), date_added: tv(lead.date_added),
                    age: tv(lead.age), gender: tv(lead.gender),
                    source: tv(lead.source) || (looksLikeSource(tv(lead.status)) ? tv(lead.status) : undefined),
                    inquiry: tv(lead.inquiry), problem: this.encryption.encrypt(tv(lead.problem)),
                    treatment_doctor: this.encryption.encrypt(tv(lead.treatment_doctor)),
                    treatment_suggested: this.encryption.encrypt(tv(lead.treatment_suggested)),
                    assigned_to_user_id: tv(lead.assigned_to_user_id),
                }));
            }
            let successCount = 0;
            if (validLeadsToInsert.length > 0) {
                const { error: insertError } = await supabase.from('opdesk_sakhi_clinic_leads').insert(validLeadsToInsert);
                if (insertError) {
                    errors.push(`Database insert failed: ${insertError.message}`);
                } else {
                    successCount = validLeadsToInsert.length;
                    
                    const actor_id = TenantContext.getUserId();
                    await this.eventsQueue.add(DFO_EVENTS.LEAD_BULK_IMPORTED, new LeadEvent(
                        clinic_id, actor_id, 'bulk_import', { action: 'bulk_import_leads', count: successCount }
                    ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });
                }
            }

            return { success: true, count: successCount, failed: errors.length, errors };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error('POST /api/leads/bulk', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Get(':id')
    async getById(@Param('id') id: string) {
        if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid lead id' }, HttpStatus.BAD_REQUEST);
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('opdesk_sakhi_clinic_leads')
            .select('*')
            .eq('id', id)
            .eq('clinic_id', clinic_id)
            .single();
        if (error?.code === 'PGRST116') throw new HttpException({ success: false, error: 'Lead not found' }, HttpStatus.NOT_FOUND);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.INTERNAL_SERVER_ERROR);
        return { success: true, data };
    }

    @Patch(':id')
    async update(@Param('id') id: string, @Body() body: any) {
        if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid lead id' }, HttpStatus.BAD_REQUEST);
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

        const supabase = this.supabaseService.getClient();
        const tv = this.utils.toValue.bind(this.utils);
        try {
            const statusRaw = tv(body.status);
            const normalizedStatus = statusRaw === 'Contacted' ? 'Follow Up' : statusRaw;
            
            const phoneStr = tv(body.phone);
            if (phoneStr !== undefined && phoneStr !== null && !isValidPhoneNumber(String(phoneStr).trim())) {
                throw new HttpException({ success: false, error: 'Invalid phone number format' }, HttpStatus.BAD_REQUEST);
            }
            const cleanPhone = phoneStr !== undefined && phoneStr !== null ? formatPhoneNumber(String(phoneStr).trim()) : undefined;

            const rawAltPhone = tv(body.alternate_phone) ?? tv(body.alternativePhoneNumber);
            let cleanAltPhone: string | null | undefined = undefined;
            if (rawAltPhone !== undefined) {
                if (rawAltPhone === null || String(rawAltPhone).trim() === '') {
                    cleanAltPhone = null;
                } else if (!isValidPhoneNumber(String(rawAltPhone).trim())) {
                    throw new HttpException({ success: false, error: 'Invalid alternate phone number format' }, HttpStatus.BAD_REQUEST);
                } else {
                    cleanAltPhone = formatPhoneNumber(String(rawAltPhone).trim());
                }
            }

            const rawAge = tv(body.age);
            let cleanAge: string | null | undefined = undefined;
            if (rawAge !== undefined) {
                if (rawAge === null || String(rawAge).trim() === '') {
                    cleanAge = null;
                } else {
                    const parsedAge = parseInt(String(rawAge), 10);
                    if (isNaN(parsedAge) || parsedAge < 0 || parsedAge > 120) {
                        throw new HttpException({ success: false, error: 'Age must be between 0 and 120' }, HttpStatus.BAD_REQUEST);
                    }
                    cleanAge = String(parsedAge);
                }
            }

            const extraInput = body.extra_details && typeof body.extra_details === 'object' ? body.extra_details : null;
            let mergedExtra: Record<string, any> | undefined = undefined;
            if (extraInput) {
                const { data: existingLead } = await supabase
                    .from('opdesk_sakhi_clinic_leads')
                    .select('extra_details')
                    .eq('id', id)
                    .eq('clinic_id', clinic_id)
                    .maybeSingle();
                const nextExtra: Record<string, any> = {
                    ...((existingLead?.extra_details && typeof existingLead.extra_details === 'object') ? existingLead.extra_details : {}),
                };
                if (extraInput.aadhar !== undefined) {
                    const aadharDigits = String(extraInput.aadhar || '').replace(/\D/g, '');
                    if (aadharDigits && (aadharDigits.length !== 12 || /^0+$/.test(aadharDigits))) {
                        throw new HttpException({ success: false, error: 'Aadhaar must be 12 valid digits' }, HttpStatus.BAD_REQUEST);
                    }
                    nextExtra.aadhar = aadharDigits || null;
                }
                if (extraInput.email !== undefined) {
                    const emailVal = String(extraInput.email || '').trim();
                    if (emailVal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
                        throw new HttpException({ success: false, error: 'Invalid email address format' }, HttpStatus.BAD_REQUEST);
                    }
                    nextExtra.email = emailVal || null;
                }
                if (extraInput.emergency_contact_phone !== undefined) {
                    const rawKin = String(extraInput.emergency_contact_phone || '').trim();
                    if (rawKin) {
                        const normKin = rawKin.replace(/\D/g, '').slice(-10);
                        if (normKin.length !== 10 || /^0+$/.test(normKin)) {
                            throw new HttpException({ success: false, error: 'Kin Contact must be 10 valid digits' }, HttpStatus.BAD_REQUEST);
                        }
                        nextExtra.emergency_contact_phone = normKin;
                    } else {
                        nextExtra.emergency_contact_phone = null;
                    }
                }
                if (extraInput.dob !== undefined) nextExtra.dob = String(extraInput.dob || '').trim() || null;
                if (extraInput.blood_group !== undefined) nextExtra.blood_group = String(extraInput.blood_group || '').trim() || null;
                if (extraInput.marital_status !== undefined) nextExtra.marital_status = String(extraInput.marital_status || '').trim() || null;
                if (extraInput.street !== undefined) nextExtra.street = String(extraInput.street || '').trim() || null;
                if (extraInput.area !== undefined) nextExtra.area = String(extraInput.area || '').trim() || null;
                if (extraInput.reason_of_visit !== undefined) nextExtra.reason_of_visit = String(extraInput.reason_of_visit || '').trim() || null;
                mergedExtra = nextExtra;
            }

            const updates = this.utils.sanitizePayload({
                name: tv(body.name), phone: cleanPhone, alternate_phone: cleanAltPhone,
                age: cleanAge, gender: tv(body.gender), location: tv(body.location),
                guardian_name: tv(body.guardian_name), notes: tv(body.notes),
                source: tv(body.source), inquiry: tv(body.inquiry), problem: tv(body.problem),
                treatment_doctor: tv(body.treatment_doctor) ?? tv(body.treatmentDoctor),
                treatment_suggested: tv(body.treatment_suggested) ?? tv(body.treatmentSuggested),
                status: normalizedStatus, assigned_to_user_id: tv(body.assigned_to_user_id) ?? tv(body.assignedToUserId),
                date_added: tv(body.date_added) ?? tv(body.dateAdded),
                extra_details: mergedExtra,
            });
            if (!Object.keys(updates).length) throw new HttpException({ success: false, error: 'No fields provided to update' }, HttpStatus.BAD_REQUEST);
            const { data, error } = await supabase
                .from('opdesk_sakhi_clinic_leads')
                .update(updates)
                .eq('id', id)
                .eq('clinic_id', clinic_id)
                .select()
                .single();
            if (error?.code === 'PGRST116') throw new HttpException({ success: false, error: 'Lead not found' }, HttpStatus.NOT_FOUND);
            if (error) throw new HttpException({ success: false, error: error.message || 'Internal Server Error', details: error.details }, HttpStatus.INTERNAL_SERVER_ERROR);
            
            const actor_id = TenantContext.getUserId();
            await this.eventsQueue.add(DFO_EVENTS.LEAD_UPDATED, new LeadEvent(
                clinic_id, actor_id, id, { action: 'update_lead', status: updates.status }
            ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

            return { success: true, data };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`PATCH /api/leads/${id}`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post(':id/re-engage')
    @UseGuards(HierarchicalRolesGuard)
    @MinRoleTier(3) // Tier 3: Everyone can re-engage leads
    async reEngage(@Param('id') id: string) {
        if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid lead id' }, HttpStatus.BAD_REQUEST);
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

        const supabase = this.supabaseService.getClient();
        try {
            const updates = { status: 'Follow Up' };
            const { data, error } = await supabase.from('opdesk_sakhi_clinic_leads').update(updates).eq('id', id).eq('clinic_id', clinic_id).select().single();
            if (error?.code === 'PGRST116') throw new HttpException({ success: false, error: 'Lead not found' }, HttpStatus.NOT_FOUND);
            if (error) throw error;
            
            const actor_id = TenantContext.getUserId();
            await this.eventsQueue.add(DFO_EVENTS.LEAD_UPDATED, new LeadEvent(
                clinic_id, actor_id, id, { action: 'update_lead', status: updates.status }
            ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

            return { success: true, data };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`POST /api/leads/${id}/re-engage`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post(':id/convert')
    @UseGuards(HierarchicalRolesGuard)
    @MinRoleTier(3) // Tier 3: Everyone can convert leads to patients
    async convertToPatient(@Param('id') id: string, @Body() body: any) {
        if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid lead id' }, HttpStatus.BAD_REQUEST);
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

        const supabase = this.supabaseService.getClient();
        try {
            const tv = this.utils.toValue.bind(this.utils);
            // 1. Fetch Lead
            const { data: lead, error: leadError } = await supabase
                .from('opdesk_sakhi_clinic_leads')
                .select('*')
                .eq('id', id)
                .eq('clinic_id', clinic_id)
                .single();
            
            if (leadError?.code === 'PGRST116') throw new HttpException({ success: false, error: 'Lead not found' }, HttpStatus.NOT_FOUND);
            if (leadError) throw leadError;
            
            if (lead.status === 'Converted') {
                throw new HttpException({ success: false, error: 'Lead is already converted' }, HttpStatus.BAD_REQUEST);
            }

            // 2. Strict Phone Validation (Prioritize body.mobile, fallback to lead.phone)
            const mobileInput = tv(body.mobile) ?? tv(body.phone) ?? lead.phone;
            const phoneStr = String(mobileInput || '').trim();
            if (!isValidPhoneNumber(phoneStr)) {
                throw new HttpException({ success: false, error: 'Invalid phone number format. Please fix the mobile number before converting.' }, HttpStatus.BAD_REQUEST);
            }
            const cleanPhone = formatPhoneNumber(phoneStr);

            const savedExtra = (lead.extra_details && typeof lead.extra_details === 'object') ? lead.extra_details : {};

            // Ensure age is provided or can be parsed (0-120)
            const ageStr = String(tv(body.age) ?? lead.age ?? '').trim();
            const parsedAge = parseInt(ageStr, 10);
            if (!ageStr || isNaN(parsedAge) || parsedAge < 0 || parsedAge > 120) {
                throw new HttpException({ success: false, error: 'Age must be a valid number between 0 and 120.' }, HttpStatus.BAD_REQUEST);
            }

            const rawAadhar = String(tv(body.aadhar) ?? savedExtra.aadhar ?? '').replace(/\D/g, '');
            if (rawAadhar && (rawAadhar.length !== 12 || /^0+$/.test(rawAadhar))) {
                throw new HttpException({ success: false, error: 'Aadhaar must be 12 valid digits.' }, HttpStatus.BAD_REQUEST);
            }
            const rawEmail = String(tv(body.email) ?? savedExtra.email ?? '').trim();
            if (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
                throw new HttpException({ success: false, error: 'Invalid email address format.' }, HttpStatus.BAD_REQUEST);
            }
            const rawKinPhone = String(tv(body.emergency_contact_phone) ?? savedExtra.emergency_contact_phone ?? '').trim();
            let cleanKinPhone: string | undefined = undefined;
            if (rawKinPhone) {
                const kinDigits = rawKinPhone.replace(/\D/g, '').slice(-10);
                if (kinDigits.length !== 10 || /^0+$/.test(kinDigits)) {
                    throw new HttpException({ success: false, error: 'Kin Contact must be 10 valid digits.' }, HttpStatus.BAD_REQUEST);
                }
                cleanKinPhone = kinDigits;
            }

            // 3. Decrypt problem and prep data
            const decryptedProblem = this.encryption.decrypt(lead.problem);
            const uhid = tv(body.uhid) || await this.utils.generateUhid(supabase);
            const rawPin = Math.floor(1000 + Math.random() * 9000).toString();
            const pin_hash = await bcrypt.hash(rawPin, 10);
            const registration_date = tv(body.registration_date) || tv(body.date) || new Date().toISOString().slice(0, 10);

            const patientPayload = this.utils.sanitizePayload({
                uhid, 
                name: tv(body.name) || lead.name, 
                mobile: phoneStr,
                relation: tv(body.relation),
                marital_status: tv(body.marital_status) ?? tv(body.maritalStatus) ?? savedExtra.marital_status ?? null,
                gender: tv(body.gender) || lead.gender || null,
                dob: tv(body.dob) ?? savedExtra.dob,
                age: parsedAge.toString(),
                blood_group: tv(body.blood_group) ?? tv(body.bloodGroup) ?? savedExtra.blood_group,
                aadhar: rawAadhar || undefined,
                email: rawEmail || undefined,
                house: tv(body.house),
                street: tv(body.street) ?? tv(body.address) ?? savedExtra.street,
                area: tv(body.area) ?? savedExtra.area ?? lead.location,
                city: tv(body.city),
                district: tv(body.district),
                state: tv(body.state),
                postal_code: tv(body.postal_code) ?? tv(body.postalCode),
                emergency_contact_name: tv(body.emergency_contact_name) || lead.guardian_name,
                emergency_contact_phone: cleanKinPhone,
                emergency_contact_relation: tv(body.emergency_contact_relation),
                assigned_doctor_id: tv(body.assigned_doctor_id),
                referral_doctor: tv(body.referral_doctor) ?? tv(body.referralDoctor),
                registration_date,
                status: tv(body.status) || 'ACTIVE',
                pin_hash
            });
            
            // 4. Execute atomic RPC
            const { data: rpcResult, error: rpcError } = await supabase.rpc('convert_lead_to_patient', {
                p_lead_id: id,
                p_clinic_id: clinic_id,
                p_patient_data: patientPayload,
                p_clinical_note: decryptedProblem
            });
            
            if (rpcError) {
                if (rpcError.message?.includes('already exists')) {
                    throw new HttpException({ success: false, error: 'Patient with this mobile already exists' }, HttpStatus.CONFLICT);
                }
                throw rpcError;
            }

            const patient_id = rpcResult.patient_id;

            // 5. Emit Events
            const actor_id = TenantContext.getUserId();
            await this.eventsQueue.add(DFO_EVENTS.PATIENT_CREATED, new PatientEvent(
                clinic_id, actor_id, patient_id, { action: 'create_patient_from_lead', lead_id: id }
            ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

            await this.eventsQueue.add(DFO_EVENTS.LEAD_UPDATED, new LeadEvent(
                clinic_id, actor_id, id, { action: 'convert_lead', status: 'Converted', patient_id: patient_id }
            ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

            return { success: true, data: { patient_id, lead_id: id }, generatedPin: rawPin };

        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            this.logger.error(`POST /api/leads/${id}/convert`, error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }
}
