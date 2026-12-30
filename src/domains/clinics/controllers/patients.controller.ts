import { Controller, Get, Post, Put, Patch, Delete, Param, Query, Body, Logger, HttpException, HttpStatus, UseGuards } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { DFO_EVENTS } from '../../../infrastructure/events/event-constants';
import { PatientEvent } from '../../../infrastructure/events/event-payloads';
import { isValidPhoneNumber, formatPhoneNumber } from '../../../common/validators/phone.validator';
import { ClinicsSupabaseService } from '../services/clinics-supabase.service';
import { ClinicsUtilsService } from '../services/clinics-utils.service';
import { ImportLocalStoreService } from '../services/import-local-store.service';
import { TenantContext } from '../../../infrastructure/context/tenant.context';
import { ClinicsAuthGuard } from '../guards/clinics-auth.guard';
import { PermissionsGuard } from '../guards/permissions.guard';
import { Permissions } from '../../../infrastructure/security/permissions.decorator';
import * as bcrypt from 'bcrypt';
import {
    BulkImportFailure,
    expandPhoneLookupVariants,
    extractExternalPatientId,
    normalizeDoctorKey,
    normalizePatientName,
    parseIsoDateOnly,
    parsePatientAge,
    phonesMatch,
} from '../helpers/patients.helpers';

@Controller('api/v1/clinics/patients')
@UseGuards(ClinicsAuthGuard, PermissionsGuard)
export class PatientsController {
    private readonly logger = new Logger(PatientsController.name);

    constructor(
        private readonly supabaseService: ClinicsSupabaseService,
        private readonly utils: ClinicsUtilsService,
        private readonly importLocalStore: ImportLocalStoreService,
        @InjectQueue('dfo_events_queue') private readonly eventsQueue: Queue,
    ) { }

    private async getOrgClinicIds(supabase: any): Promise<string[]> {
        const clinic_id = TenantContext.getClinicId();
        let orgId = TenantContext.getOrganizationId();
        if (!orgId && clinic_id) {
            const { data: clinicRow } = await supabase
                .from('opdesk_clinics')
                .select('organization_id')
                .eq('id', clinic_id)
                .maybeSingle();
            orgId = clinicRow?.organization_id || undefined;
        }
        if (!orgId) {
            return clinic_id ? [clinic_id] : [];
        }
        const { data: orgClinics } = await supabase
            .from('opdesk_clinics')
            .select('id')
            .eq('organization_id', orgId);
        const ids = (orgClinics || []).map((c: any) => c.id).filter(Boolean);
        return ids.length > 0 ? ids : (clinic_id ? [clinic_id] : []);
    }

    private async assertPatientInOrg(supabase: any, patientId: string): Promise<string[]> {
        if (!this.utils.isUuid(patientId)) {
            throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
        }
        const orgClinicIds = await this.getOrgClinicIds(supabase);
        const { data: patient } = await supabase
            .from('opdesk_sakhi_clinic_patients')
            .select('id, clinic_id')
            .eq('id', patientId)
            .in('clinic_id', orgClinicIds)
            .maybeSingle();
        if (!patient) {
            throw new HttpException({ success: false, error: 'Patient not found in organization' }, HttpStatus.NOT_FOUND);
        }
        return orgClinicIds;
    }

    @Get()
    async list(
        @Query('phone') phone?: string,
        @Query('q') q?: string,
        @Query('page') page = '1',
        @Query('limit') limit = '20',
        @Query('status') status?: string,
        @Query('gender') gender?: string,
        @Query('month') month?: string,
        @Query('scope') listScope?: string,
    ) {
        const clinic_id = TenantContext.getClinicId();

        if (!clinic_id && !TenantContext.isOrgAdmin()) {
            throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        }

        const supabase = this.supabaseService.getClient();
        const hasSearch = Boolean((q && q.trim()) || (phone && phone.trim()));
        const useOrgScope = listScope === 'org' || hasSearch || (listScope === undefined && TenantContext.isOrgAdmin() && !clinic_id);
        const { ids: orgIds, branchMap } = await this.utils.getOrgClinicScope(supabase);
        const allowedClinicIds = useOrgScope ? orgIds : (clinic_id ? [clinic_id] : []);
        const summaryClinicIds = listScope === 'org' ? orgIds : (clinic_id ? [clinic_id] : orgIds);
        const pageNum = Math.max(1, Number(page) || 1);
        const limitNum = Math.max(1, Math.min(200, Number(limit) || 20));
        const from = (pageNum - 1) * limitNum;
        const to = from + limitNum - 1;
        try {
            let query = supabase.from('opdesk_sakhi_clinic_patients').select('*', { count: 'exact' });
            if (allowedClinicIds.length === 1) {
                query = query.eq('clinic_id', allowedClinicIds[0]);
            } else if (allowedClinicIds.length > 1) {
                query = query.in('clinic_id', allowedClinicIds);
            }
            if (phone) {
                query = query.eq('mobile', phone);
            } else {
                if (q && q.trim()) {
                    const safeQ = q.trim().replace(/[,\.()"]/g, '');
                    if (safeQ) {
                        query = query.or(
                            `name.ilike.%${safeQ}%,mobile.ilike.%${safeQ}%,uhid.ilike.%${safeQ}%,extra_details->>external_patient_id.ilike.%${safeQ}%,extra_details->sparta->>patient_id.ilike.%${safeQ}%`,
                        );
                    }
                }
                if (status && status !== 'All Patients') {
                    query = query.ilike('status', status.trim());
                }
                if (gender && gender !== 'All Genders') {
                    query = query.ilike('gender', gender.trim());
                }
                if (month && /^\d{4}-\d{2}$/.test(month.trim())) {
                    const [yearStr, monStr] = month.trim().split('-');
                    const y = parseInt(yearStr, 10);
                    const m = parseInt(monStr, 10);
                    if (m >= 1 && m <= 12) {
                        const monthStart = `${yearStr}-${monStr}-01`;
                        const nextY = m === 12 ? y + 1 : y;
                        const nextM = m === 12 ? 1 : m + 1;
                        const nextMonthStart = `${String(nextY).padStart(4, '0')}-${String(nextM).padStart(2, '0')}-01`;
                        query = query.gte('registration_date', monthStart).lt('registration_date', nextMonthStart);
                    }
                }
                query = query.order('created_at', { ascending: false });
            }
            query = query.range(from, to);

            const now = new Date();
            const curYear = now.getUTCFullYear();
            const curMon = now.getUTCMonth() + 1;
            const curMonthStart = `${String(curYear).padStart(4, '0')}-${String(curMon).padStart(2, '0')}-01`;
            const nextCurY = curMon === 12 ? curYear + 1 : curYear;
            const nextCurM = curMon === 12 ? 1 : curMon + 1;
            const curMonthEnd = `${String(nextCurY).padStart(4, '0')}-${String(nextCurM).padStart(2, '0')}-01`;

            const scope = (qBuilder: any) => (
                summaryClinicIds.length === 1
                    ? qBuilder.eq('clinic_id', summaryClinicIds[0])
                    : summaryClinicIds.length > 1
                        ? qBuilder.in('clinic_id', summaryClinicIds)
                        : qBuilder
            );

            const [listRes, totalRes, activeRes, monthRes] = await Promise.all([
                query,
                scope(supabase.from('opdesk_sakhi_clinic_patients').select('id', { count: 'exact', head: true })),
                scope(supabase.from('opdesk_sakhi_clinic_patients').select('id', { count: 'exact', head: true }).ilike('status', 'Active')),
                scope(
                    supabase
                        .from('opdesk_sakhi_clinic_patients')
                        .select('id', { count: 'exact', head: true })
                        .or(`and(extra_details->>reg_date.gte.${curMonthStart},extra_details->>reg_date.lt.${curMonthEnd}),and(extra_details->>reg_date.is.null,registration_date.gte.${curMonthStart},registration_date.lt.${curMonthEnd})`),
                ),
            ]);

            if (listRes.error) throw listRes.error;
            const data = (listRes.data ?? []).map((p: any) => ({
                ...p,
                branch_code: branchMap[p.clinic_id]?.branch_code || null,
                branch_name: branchMap[p.clinic_id]?.name || null,
            }));
            const totalFiltered = listRes.count ?? data.length;

            return {
                success: true,
                data,
                pagination: { page: pageNum, limit: limitNum, total: totalFiltered },
                summary: {
                    totalPatients: totalRes.count ?? totalFiltered,
                    activeCases: activeRes.count ?? 0,
                    newThisMonth: monthRes.count ?? 0,
                },
            };
        } catch (error: any) {
            this.logger.error('GET /api/patients', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post()
    async create(@Body() body: any) {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

        const supabase = this.supabaseService.getClient();
        const tv = this.utils.toValue.bind(this.utils);
        try {
            const rawName = tv(body?.name);
            const mobile = tv(body?.mobile) ?? tv(body?.phone);
            const marital_status = tv(body?.marital_status) ?? tv(body?.maritalStatus) ?? null;
            const registration_date = tv(body?.registration_date) || tv(body?.date) || new Date().toISOString().slice(0, 10);
            const gender = tv(body?.gender) || null;

            if (!rawName || !mobile) {
                throw new HttpException({ success: false, error: 'name and mobile (or phone) are required' }, HttpStatus.BAD_REQUEST);
            }

            // Normalize name: trim whitespace, collapse multiple spaces, title-case consistency
            const name = String(rawName).trim().replace(/\s+/g, ' ');

            // Strict number format check (supports 10-15 digits, optional leading +)
            const mobileStr = String(mobile).trim();
            if (!isValidPhoneNumber(mobileStr)) {
                throw new HttpException({ success: false, error: 'Invalid mobile number format. Must be a valid 10-15 digit number.' }, HttpStatus.BAD_REQUEST);
            }

            const cleanMobile = formatPhoneNumber(mobileStr);

            const cleanAadhar = String(tv(body?.aadhar) || '').replace(/\D/g, '');
            if (!cleanAadhar || !/^\d{12}$/.test(cleanAadhar) || /^0{12}$/.test(cleanAadhar)) {
                throw new HttpException({ success: false, error: 'Valid 12-digit Aadhar number is required' }, HttpStatus.BAD_REQUEST);
            }

            // Allow multiple family members to share the same mobile number.
            // Only block exact duplicates where both name AND mobile match across the organization.
            // Using .limit(1) instead of .maybeSingle() to safely handle pre-existing duplicates in the DB.
            const orgClinicIds = await this.getOrgClinicIds(supabase);
            const { data: exactDuplicates, error: existingError } = await supabase
                .from('opdesk_sakhi_clinic_patients').select('id').in('clinic_id', orgClinicIds).eq('mobile', cleanMobile).ilike('name', name).limit(1);
            if (existingError) throw existingError;
            if (exactDuplicates && exactDuplicates.length > 0) {
                throw new HttpException({ success: false, error: 'A patient with this exact name and mobile number already exists' }, HttpStatus.CONFLICT);
            }

            let resolvedLeadId = tv(body?.lead_id) || null;
            const leadAction = String(tv(body?.lead_action) || '').trim().toLowerCase();
            let matchedLead: any = null;
            if (!resolvedLeadId) {
                const last10 = cleanMobile.replace(/\D/g, '').slice(-10);
                const { data: openLeads } = await supabase
                    .from('opdesk_sakhi_clinic_leads')
                    .select('id, name, phone, status, source, problem')
                    .in('clinic_id', orgClinicIds)
                    .ilike('phone', `%${last10}%`)
                    .not('status', 'in', '("Converted","Rejected")')
                    .order('created_at', { ascending: false })
                    .limit(1);

                matchedLead = openLeads?.[0] || null;
                if (matchedLead && leadAction !== 'convert' && leadAction !== 'reject') {
                    throw new HttpException(
                        {
                            success: false,
                            requiresLeadDecision: true,
                            matchingLead: matchedLead,
                            error: `An open lead "${matchedLead.name}" (${matchedLead.phone}) already exists. Choose to convert or reject the lead.`,
                        },
                        HttpStatus.CONFLICT,
                    );
                }
                if (matchedLead && leadAction === 'convert') {
                    resolvedLeadId = matchedLead.id;
                }
            }

            const autoGenerateUhid = !tv(body?.uhid);
            let uhid = tv(body?.uhid) || (await this.utils.generateUhid(supabase));
            const rawPin = Math.floor(1000 + Math.random() * 9000).toString();
            const pin_hash = await bcrypt.hash(rawPin, 10);
            const rawExtra = body?.extra_details;
            const extra_details =
                rawExtra && typeof rawExtra === 'object' && !Array.isArray(rawExtra) ? rawExtra : {};

            const buildPayload = (nextUhid: string) =>
                this.utils.sanitizePayload({
                    clinic_id, uhid: nextUhid, lead_id: resolvedLeadId, name, relation: tv(body.relation), marital_status, gender,
                    dob: tv(body.dob), age: tv(body.age), blood_group: tv(body.blood_group) ?? tv(body.bloodGroup),
                    aadhar: tv(body.aadhar), mobile: cleanMobile, email: tv(body.email), house: tv(body.house),
                    street: tv(body.street) ?? tv(body.address), area: tv(body.area), city: tv(body.city),
                    district: tv(body.district), state: tv(body.state),
                    postal_code: tv(body.postal_code) ?? tv(body.postalCode),
                    location: tv(body.location),
                    emergency_contact_name: tv(body.emergency_contact_name),
                    emergency_contact_phone: tv(body.emergency_contact_phone),
                    emergency_contact_relation: tv(body.emergency_contact_relation),
                    assigned_doctor_id: tv(body.assigned_doctor_id),
                    referral_doctor: tv(body.referral_doctor) ?? tv(body.referralDoctor),
                    registration_date, status: tv(body.status),
                    extra_details,
                    pin_hash // Save the newly generated PIN
                });

            let data: any = null;
            let error: any = null;
            for (let attempt = 0; attempt < (autoGenerateUhid ? 4 : 1); attempt++) {
                const res = await supabase.from('opdesk_sakhi_clinic_patients').insert(buildPayload(uhid)).select().single();
                if (!res.error) {
                    data = res.data;
                    error = null;
                    break;
                }
                error = res.error;
                if (autoGenerateUhid && this.utils.isUhidUniqueViolation(res.error) && attempt < 3) {
                    uhid = await this.utils.generateUhid(supabase);
                    continue;
                }
                break;
            }
            if (error) throw error;

            if (matchedLead && (leadAction === 'convert' || leadAction === 'reject')) {
                await supabase
                    .from('opdesk_sakhi_clinic_leads')
                    .update({ status: leadAction === 'convert' ? 'Converted' : 'Rejected' })
                    .eq('id', matchedLead.id);
            } else if (resolvedLeadId) {
                await supabase
                    .from('opdesk_sakhi_clinic_leads')
                    .update({ status: 'Converted' })
                    .eq('id', resolvedLeadId);
            }

            const actor_id = TenantContext.getUserId();
            try {
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_CREATED, new PatientEvent(
                    clinic_id, actor_id, data.id, { action: 'create_patient' }
                ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });
            } catch (queueErr: any) {
                this.logger.warn(`Failed to queue PATIENT_CREATED event (Redis unavailable): ${queueErr?.message}`);
            }

            return { success: true, data, generatedPin: rawPin };
        } catch (error: any) {
            if (error instanceof HttpException) throw error;
            // Handle DB unique constraint violation gracefully (uq_clinic_patient_mobile)
            // This fires when the DB-level UNIQUE(clinic_id, mobile) constraint hasn't been dropped yet.
            if (error?.code === '23505') {
                this.logger.warn('DB unique constraint hit on mobile — constraint needs to be dropped for family member support', { clinic_id, mobile: body?.mobile || body?.phone });
                throw new HttpException({ success: false, error: 'A patient with this mobile number already exists. To register family members with the same number, the database constraint must be updated.' }, HttpStatus.CONFLICT);
            }
            this.logger.error('POST /api/patients', error);
            throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    private requireOrgAdminForImport() {
        if (!TenantContext.isOrgAdmin()) {
            throw new HttpException(
                { success: false, error: 'Forbidden: Org Admin access required' },
                HttpStatus.FORBIDDEN,
            );
        }
    }

    private parseExcelOrIsoDate(val: any): string {
        if (typeof val === 'number' && val > 20000 && val < 90000) {
            const utcMs = Math.round((val - 25569) * 86400 * 1000);
            return new Date(utcMs).toISOString().slice(0, 10);
        }
        const str = String(val || '').trim();
        const iso = parseIsoDateOnly(str);
        if (iso.valid && iso.date) return iso.date;
        if (/^\d+(\.\d+)?$/.test(str)) {
            const num = Number(str);
            if (num > 20000 && num < 90000) {
                const utcMs = Math.round((num - 25569) * 86400 * 1000);
                return new Date(utcMs).toISOString().slice(0, 10);
            }
        }
        return new Date().toISOString().slice(0, 10);
    }

    private resolveBranchFromPatientId(
        patientId: string,
        branchByCode: Map<string, { clinicId: string; branchCode: string }>,
        explicitBranchCode?: string,
    ): { clinicId: string; branchCode: string } | null {
        if (explicitBranchCode) {
            const hit = branchByCode.get(explicitBranchCode.trim().toUpperCase());
            if (hit) return hit;
        }
        const clean = String(patientId || '').trim().toUpperCase();
        if (!clean) return null;
        const codes = Array.from(branchByCode.keys()).sort((a, b) => b.length - a.length);
        for (const code of codes) {
            if (clean.startsWith(code)) {
                // During patient import only, redirect 'G' (e.g. G1, G10) to 'VSP' instead of Jail Rd
                if (code === 'G' && branchByCode.has('VSP')) {
                    return branchByCode.get('VSP')!;
                }
                return branchByCode.get(code)!;
            }
        }
        return null;
    }

    private async classifyPatientImportRows(
        supabase: any,
        orgIds: string[],
        branchMap: Record<string, { branch_code?: string | null; name?: string | null }>,
        rows: any[],
        fallbackClinicId?: string,
    ) {
        const branchByCode = new Map<string, { clinicId: string; branchCode: string }>();
        for (const [id, info] of Object.entries(branchMap)) {
            if (info?.branch_code) {
                branchByCode.set(String(info.branch_code).toUpperCase(), { clinicId: id, branchCode: String(info.branch_code).toUpperCase() });
            }
        }

        // Paginated bulk load of org patients (zero N+1)
        const existingPatients: any[] = [];
        let from = 0;
        const pageSize = 1000;
        while (true) {
            const { data, error } = await supabase
                .from('opdesk_sakhi_clinic_patients')
                .select('id, uhid, name, mobile, clinic_id, extra_details')
                .in('clinic_id', orgIds)
                .range(from, from + pageSize - 1);
            if (error || !data?.length) break;
            existingPatients.push(...data);
            if (data.length < pageSize) break;
            from += pageSize;
        }

        const dbByLegacyId = new Map<string, any[]>();
        const dbByNamePhone = new Map<string, any>();
        for (const p of existingPatients) {
            const extId = String(p.extra_details?.external_patient_id || p.extra_details?.sparta?.patient_id || '').trim().toUpperCase();
            if (extId) {
                const list = dbByLegacyId.get(extId) || [];
                list.push(p);
                dbByLegacyId.set(extId, list);
            }
            const key = `${normalizePatientName(p.name || '').toLowerCase()}|${String(p.mobile || '').replace(/\D/g, '').slice(-10)}`;
            if (p.name && p.mobile) dbByNamePhone.set(key, p);
        }

        // Count duplicate legacy IDs and (Name + Phone) inside the uploaded sheet
        const batchIdCounts = new Map<string, number>();
        const batchNamePhoneCounts = new Map<string, number>();
        for (const r of rows) {
            const pid = String(r.patientId || r.PatientId || '').trim().toUpperCase();
            if (pid) batchIdCounts.set(pid, (batchIdCounts.get(pid) || 0) + 1);
            const nm = String(r.name ?? r.Name ?? '').replace(/\s+/g, ' ').trim();
            const ph = String(r.phone ?? r.Phone ?? r.mobile ?? '').replace(/\D/g, '').slice(-10);
            if (nm && ph) {
                const npKey = `${normalizePatientName(nm).toLowerCase()}|${ph}`;
                batchNamePhoneCounts.set(npKey, (batchNamePhoneCounts.get(npKey) || 0) + 1);
            }
        }

        const green: any[] = [];
        const yellow: any[] = [];
        const red: any[] = [];

        for (let idx = 0; idx < rows.length; idx++) {
            const r = rows[idx];
            const rowIndex = r.rowIndex ?? idx + 1;
            const legacyId = String(r.patientId ?? r.PatientId ?? '').trim().toUpperCase();
            const name = String(r.name ?? r.Name ?? '').replace(/\s+/g, ' ').trim();
            const phoneRaw = String(r.phone ?? r.Phone ?? r.mobile ?? '').replace(/\D/g, '').slice(-10);
            const genderAgeRaw = String(r.genderAge ?? r['Gender/Age'] ?? '');
            const gender = r.gender || (genderAgeRaw.toLowerCase().includes('male') && !genderAgeRaw.toLowerCase().includes('female') ? 'Male' : genderAgeRaw.toLowerCase().includes('female') ? 'Female' : 'Other');
            const ageMatch = genderAgeRaw.match(/(\d{1,3})/);
            const age = r.age ? Number(r.age) : ageMatch ? Number(ageMatch[1]) : null;
            const regDate = this.parseExcelOrIsoDate(r.regAt ?? r['Reg.At']);
            const resolvedBranch =
                this.resolveBranchFromPatientId(legacyId, branchByCode, r.branchCode) ||
                (fallbackClinicId && branchMap[fallbackClinicId]?.branch_code
                    ? { clinicId: fallbackClinicId, branchCode: String(branchMap[fallbackClinicId].branch_code).toUpperCase() }
                    : null);

            if (!name || name.replace(/[^a-zA-Z]/g, '').length < 3) {
                red.push({ ...r, rowIndex, patientId: legacyId, name, phone: phoneRaw, regDate, status: 'red', reason: 'Patient Name must be at least 3 letters' });
                continue;
            }
            if (!phoneRaw || !/^\d{10}$/.test(phoneRaw) || /^0{10}$/.test(phoneRaw)) {
                red.push({ ...r, rowIndex, patientId: legacyId, name, phone: phoneRaw, regDate, status: 'red', reason: 'Phone must be a valid 10-digit number' });
                continue;
            }
            if (!resolvedBranch) {
                red.push({ ...r, rowIndex, patientId: legacyId, name, phone: phoneRaw, regDate, status: 'red', reason: `Unknown branch for PatientId "${legacyId || '(blank)'}"` });
                continue;
            }

            const dbIdMatches = legacyId ? dbByLegacyId.get(legacyId) || [] : [];
            const batchDupCount = legacyId ? batchIdCounts.get(legacyId) || 0 : 0;
            const namePhoneKey = `${normalizePatientName(name).toLowerCase()}|${phoneRaw}`;
            const dbPersonMatch = phoneRaw ? dbByNamePhone.get(namePhoneKey) : null;

            if (!r.confirmedYellow && dbIdMatches.length > 0) {
                yellow.push({
                    ...r,
                    rowIndex,
                    patientId: legacyId,
                    name,
                    phone: phoneRaw,
                    gender,
                    age,
                    regDate,
                    branchCode: resolvedBranch.branchCode,
                    clinicId: resolvedBranch.clinicId,
                    status: 'yellow',
                    reason: `PatientId "${legacyId}" already exists in DB (${dbIdMatches[0].name})`,
                });
                continue;
            }
            if (!r.confirmedYellow && batchDupCount > 1) {
                yellow.push({
                    ...r,
                    rowIndex,
                    patientId: legacyId,
                    name,
                    phone: phoneRaw,
                    gender,
                    age,
                    regDate,
                    branchCode: resolvedBranch.branchCode,
                    clinicId: resolvedBranch.clinicId,
                    status: 'yellow',
                    reason: `Duplicate PatientId "${legacyId}" appears ${batchDupCount} times in uploaded sheet`,
                });
                continue;
            }
            if (!r.confirmedYellow && dbPersonMatch) {
                yellow.push({
                    ...r,
                    rowIndex,
                    patientId: legacyId,
                    name,
                    phone: phoneRaw,
                    gender,
                    age,
                    regDate,
                    branchCode: resolvedBranch.branchCode,
                    clinicId: resolvedBranch.clinicId,
                    status: 'yellow',
                    reason: `Patient "${name}" (${phoneRaw}) already exists in DB (UHID: ${dbPersonMatch.uhid})`,
                });
                continue;
            }
            const batchNamePhoneDupCount = phoneRaw ? batchNamePhoneCounts.get(namePhoneKey) || 0 : 0;
            if (!r.confirmedYellow && batchNamePhoneDupCount > 1) {
                yellow.push({
                    ...r,
                    rowIndex,
                    patientId: legacyId,
                    name,
                    phone: phoneRaw,
                    gender,
                    age,
                    regDate,
                    branchCode: resolvedBranch.branchCode,
                    clinicId: resolvedBranch.clinicId,
                    status: 'yellow',
                    reason: `Duplicate Name + Phone ("${name}" / ${phoneRaw}) appears ${batchNamePhoneDupCount} times in uploaded sheet`,
                });
                continue;
            }

            green.push({
                ...r,
                rowIndex,
                patientId: legacyId,
                name,
                phone: phoneRaw,
                gender,
                age,
                regDate,
                branchCode: resolvedBranch.branchCode,
                clinicId: resolvedBranch.clinicId,
                status: 'green',
                reason: r.confirmedYellow ? 'Resolved by Org Admin' : '',
            });
        }

        return { green, yellow, red };
    }

    @Post('import-preview')
    async importPreview(@Body() body: any) {
        this.requireOrgAdminForImport();
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const supabase = this.supabaseService.getClient();
        const { ids: orgIds, branchMap } = await this.utils.getOrgClinicScope(supabase);
        const targetIds = orgIds.length > 0 ? orgIds : [clinic_id];
        const result = await this.classifyPatientImportRows(supabase, targetIds, branchMap, rows, body?.fallbackClinicId);
        return {
            success: true,
            data: {
                summary: { total: rows.length, green: result.green.length, yellow: result.yellow.length, red: result.red.length },
                green: result.green,
                yellow: result.yellow,
                red: result.red,
            },
        };
    }

    @Post('import-commit')
    async importCommit(@Body() body: any) {
        this.requireOrgAdminForImport();
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const supabase = this.supabaseService.getClient();
        const { ids: orgIds, branchMap, organizationId } = await this.utils.getOrgClinicScope(supabase);
        const targetIds = orgIds.length > 0 ? orgIds : [clinic_id];
        const classified = await this.classifyPatientImportRows(supabase, targetIds, branchMap, rows, body?.fallbackClinicId);

        // Sort chronologically by Reg.At ASC before assigning <BRANCH>-YYYYMMDD-001 UHIDs
        const toInsert = [...classified.green].sort((a, b) => String(a.regDate).localeCompare(String(b.regDate)));
        if (!toInsert.length) {
            return { success: true, data: { inserted: 0, unresolved: [...classified.yellow, ...classified.red] } };
        }

        const uhids =
            process.env.LOCAL_IMPORT_SANDBOX === 'true'
                ? await this.importLocalStore.allocatePatientUhids(
                    toInsert.map((r) => ({ branchCode: r.branchCode, regDate: r.regDate })),
                )
                : await Promise.all(
                    toInsert.map(async (r) => {
                        const { data: uhid, error: rpcErr } = await supabase.rpc('next_branch_patient_uhid', {
                            p_clinic_id: r.clinicId,
                            p_reg_date: r.regDate,
                        });
                        if (rpcErr || !uhid) {
                            const fallback = await this.importLocalStore.allocatePatientUhids([
                                { branchCode: r.branchCode, regDate: r.regDate },
                            ]);
                            return fallback[0];
                        }
                        return uhid as string;
                    }),
                );

        const actor = TenantContext.getUserId() || 'org_admin';
        const yellowLogs: any[] = [];
        let inserted = 0;

        for (let i = 0; i < toInsert.length; i += 250) {
            const slice = toInsert.slice(i, i + 250);
            const payloads = slice.map((r, j) => ({
                clinic_id: r.clinicId,
                uhid: uhids[i + j],
                name: r.name,
                mobile: r.phone || '',
                gender: r.gender || 'Other',
                age: r.age || null,
                status: r.statusText || 'Active',
                registration_date: r.regDate || null,
                email: r.email || r.Email || null,
                area: r.area || r.Area || null,
                referral_doctor: r.referredDetails || r['Referred Details'] || null,
                extra_details: {
                    external_patient_id: r['Proposed Patient ID'] || r.patientId || null,
                    reg_date: r.regDate || null,
                    area: r.area || r.Area || null,
                    referred_type: r.referredType || r['Referred Type'] || null,
                    referred_details: r.referredDetails || r['Referred Details'] || null,
                    surrogate: r.surrogate || r.Surrogate || null,
                    nationality: r.nationality || r.Nationality || null,
                    treatment_doctor: r.treatmentDoctor || r['Treatment Doctor'] || null,
                    email: r.email || r.Email || null,
                    education: r.education || r.Education || null,
                    marketing_person: r.marketingPerson || r['Marketing Person'] || null,
                    reason_of_visit: r.reasonOfVisit || r['Reason Of Visit'] || null,
                    reg_by: r.regBy || r['Reg.By'] || null,
                },
            }));
            const { data: saved, error: insErr } = await supabase
                .from('opdesk_sakhi_clinic_patients')
                .insert(payloads)
                .select('id');
            if (insErr) {
                this.logger.error(`Patient importCommit chunk failed: ${insErr.message}`);
                continue;
            }
            inserted += (saved || []).length;
            slice.forEach((r, j) => {
                if (r.confirmedYellow && saved?.[j]?.id) {
                    yellowLogs.push({
                        import_type: 'patient',
                        clinic_id: r.clinicId,
                        organization_id: organizationId || undefined,
                        original_row: r.rawRow || { patientId: r.patientId, name: r.name, phone: r.phone, regDate: r.regDate },
                        flag_reason: r.previousReason || 'Yellow patient row resolved',
                        resolution_action: 'confirmed_create_patient',
                        resolved_patient_id: saved[j].id,
                        resolved_by: actor,
                    });
                }
            });
        }

        await this.importLocalStore.appendYellowAuditLogs(yellowLogs);

        return {
            success: true,
            data: {
                inserted,
                unresolved: [...classified.yellow, ...classified.red],
            },
        };
    }

    @Post('bulk')
    async bulkCreate(@Body() body: any) {
        const clinic_id = TenantContext.getClinicId();
        if (!clinic_id) {
            throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        }

        const rows = body?.rows;
        if (!Array.isArray(rows)) {
            throw new HttpException({ success: false, error: 'rows must be an array' }, HttpStatus.BAD_REQUEST);
        }
        if (rows.length > 500) {
            throw new HttpException({ success: false, error: 'Batch size cannot exceed 500 rows per request' }, HttpStatus.BAD_REQUEST);
        }
        if (rows.length === 0) {
            return { success: true, data: { inserted: 0, alreadyImported: 0, failed: 0, failures: [] } };
        }

        const supabase = this.supabaseService.getClient();
        const tv = this.utils.toValue.bind(this.utils);

        try {
            const forceGenerateUhid = body?.generate_uhid === true;

            // 1. Pre-collect batch UHIDs (only when explicitly supplied) and phone lookup variants for bounded DB dedup
            const batchUhids = new Set<string>();
            const batchMobileVariants = new Set<string>();
            for (const row of rows) {
                const rawUhid = !forceGenerateUhid ? tv(row?.uhid) : undefined;
                if (rawUhid) batchUhids.add(String(rawUhid).trim());
                const rawMobile = tv(row?.mobile) ?? tv(row?.phone);
                if (rawMobile) {
                    const formatted = formatPhoneNumber(String(rawMobile));
                    if (formatted) {
                        expandPhoneLookupVariants(formatted).forEach((v) => batchMobileVariants.add(v));
                    }
                }
            }

                        // 2. Fetch existing patients in this clinic matching batch UHIDs or phone numbers
                        const existingByUhid = new Map<string, { id: string; uhid: string; name: string; mobile: string }>();
                        const existingByMobile = new Map<string, { id: string; uhid: string; name: string; mobile: string }[]>();

                        const addExisting = (p: { id: string; uhid: string; name: string; mobile: string }) => {
                            if (p.uhid) existingByUhid.set(String(p.uhid).trim(), p);
                            if (p.mobile) {
                                const norm = formatPhoneNumber(p.mobile);
                                const list = existingByMobile.get(norm) || [];
                                if (!list.some((item) => item.id === p.id)) {
                                    list.push(p);
                                    existingByMobile.set(norm, list);
                                }
                                const digits = norm.replace(/\D/g, '');
                                if (digits.length >= 10) {
                                    const last10 = digits.slice(-10);
                                    const last10List = existingByMobile.get(last10) || [];
                                    if (!last10List.some((item) => item.id === p.id)) {
                                        last10List.push(p);
                                        existingByMobile.set(last10, last10List);
                                    }
                                }
                            }
                        };

                        const fetchExistingByColumn = async (column: 'uhid' | 'mobile', values: string[]) => {
                            if (values.length === 0) return;

                            // Keep each PostgREST GET URL well below the ~4 KB upstream proxy limit (avoids 502 Bad Gateway)
                            const MAX_ITEMS_PER_QUERY = 50;
                            const MAX_ENCODED_CHARS_PER_QUERY = 1200;
                            const slices: string[][] = [];
                            let currentSlice: string[] = [];
                            let currentLen = 0;

                            for (const val of values) {
                                const encodedLen = encodeURIComponent(val).length + 1;
                                if (
                                    currentSlice.length > 0 &&
                                    (currentSlice.length >= MAX_ITEMS_PER_QUERY || currentLen + encodedLen > MAX_ENCODED_CHARS_PER_QUERY)
                                ) {
                                    slices.push(currentSlice);
                                    currentSlice = [];
                                    currentLen = 0;
                                }
                                currentSlice.push(val);
                                currentLen += encodedLen;
                            }
                            if (currentSlice.length > 0) {
                                slices.push(currentSlice);
                            }

                            const CONCURRENCY = 4;
                            for (let i = 0; i < slices.length; i += CONCURRENCY) {
                                const wave = slices.slice(i, i + CONCURRENCY);
                                const results = await Promise.all(
                                    wave.map((slice) =>
                                        supabase
                                            .from('opdesk_sakhi_clinic_patients')
                                            .select('id, uhid, name, mobile')
                                            .eq('clinic_id', clinic_id)
                                            .in(column, slice),
                                    ),
                                );
                                for (const { data: rowsChunk, error: chunkErr } of results) {
                                    if (chunkErr) throw chunkErr;
                                    (rowsChunk || []).forEach(addExisting);
                                }
                            }
                        };

                        await fetchExistingByColumn('uhid', Array.from(batchUhids));
                        await fetchExistingByColumn('mobile', Array.from(batchMobileVariants));

                        // 3. Load clinic staff once to resolve Treatment Doctor names -> assigned_doctor_id UUID
                        const doctorByName = new Map<string, string | null>();
                        const { data: staffRows } = await supabase
                            .from('opdesk_sakhi_clinic_users')
                            .select('id, first_name, last_name, role')
                            .eq('clinic_id', clinic_id);

                        for (const s of staffRows || []) {
                            const fullName = normalizePatientName(`${s.first_name || ''} ${s.last_name || ''}`);
                            if (!fullName) continue;
                            const key = normalizeDoctorKey(fullName);
                            if (!key) continue;
                            if (doctorByName.has(key)) {
                                doctorByName.set(key, null); // Ambiguous duplicate doctor name
                            } else {
                                doctorByName.set(key, s.id);
                            }
                        }

                        // 4. Pre-scan batch for duplicate explicit UHIDs (only when caller explicitly sends internal uhid)
                        const batchUhidRowNums = new Map<string, number[]>();
                        const batchPersonGroups = new Map<string, { uhids: Set<string>; rowNums: number[] }>();
                        if (!forceGenerateUhid) {
                            for (let idx = 0; idx < rows.length; idx++) {
                                const rawRow = rows[idx] || {};
                                const rowNum = typeof rawRow.row === 'number' && rawRow.row > 0 ? rawRow.row : idx + 1;
                                const rawUhid = tv(rawRow.uhid);
                                const uhid = rawUhid ? String(rawUhid).trim() : '';
                                if (!uhid) continue;

                                const uhidList = batchUhidRowNums.get(uhid) || [];
                                uhidList.push(rowNum);
                                batchUhidRowNums.set(uhid, uhidList);

                                const rawName = tv(rawRow.name);
                                const rawMobile = tv(rawRow.mobile) ?? tv(rawRow.phone);
                                if (rawName && rawMobile && isValidPhoneNumber(String(rawMobile).trim())) {
                                    const cleanMob = formatPhoneNumber(String(rawMobile).trim());
                                    const d = cleanMob.replace(/\D/g, '');
                                    const l10 = d.length >= 10 ? d.slice(-10) : d;
                                    const personKey = `${l10 || cleanMob}|${normalizePatientName(String(rawName)).toLowerCase()}`;
                                    const grp = batchPersonGroups.get(personKey) || { uhids: new Set<string>(), rowNums: [] };
                                    grp.uhids.add(uhid);
                                    grp.rowNums.push(rowNum);
                                    batchPersonGroups.set(personKey, grp);
                                }
                            }
                        }

                        // 5. Validate and classify every row in the batch (every row is accounted for)
                        const failures: BulkImportFailure[] = [];
                        const validRowsToInsert: { row: number; needsGeneratedUhid: boolean; externalPatientId?: string; payload: Record<string, any> }[] = [];
                        const seenMobileNameInBatch = new Set<string>();
                        let alreadyImported = 0;

                        for (let idx = 0; idx < rows.length; idx++) {
                            const rawRow = rows[idx] || {};
                            const rowNum = typeof rawRow.row === 'number' && rawRow.row > 0 ? rawRow.row : idx + 1;
                            const rawUhid = !forceGenerateUhid ? tv(rawRow.uhid) : undefined;
                            const uhid = rawUhid ? String(rawUhid).trim() : '';
                            const externalPatientId = extractExternalPatientId(rawRow);
                            const rawName = tv(rawRow.name);
                            const rawMobile = tv(rawRow.mobile) ?? tv(rawRow.phone);

                            const pushFailure = (reason: string) => {
                                failures.push({
                                    row: rowNum,
                                    patientId: uhid || externalPatientId || '',
                                    name: rawName ? String(rawName) : '',
                                    phone: rawMobile ? String(rawMobile) : '',
                                    reason,
                                });
                            };

                            const dupUhidRows = uhid ? batchUhidRowNums.get(uhid) : undefined;
                            if (dupUhidRows && dupUhidRows.length > 1) {
                                pushFailure(
                                    `Duplicate PatientId "${uhid}" appears ${dupUhidRows.length} times in batch (rows ${dupUhidRows.join(', ')}) — all matching rows rejected; keep or fix only one`,
                                );
                                continue;
                            }

                            if (!rawName || !rawMobile) {
                                pushFailure('name and mobile (or phone) are required');
                                continue;
                            }

                            const name = normalizePatientName(String(rawName));
                            const mobileStr = String(rawMobile).trim();
                            if (!isValidPhoneNumber(mobileStr)) {
                                pushFailure('Invalid mobile number format. Must be a valid 10-15 digit number.');
                                continue;
                            }
                            const cleanMobile = formatPhoneNumber(mobileStr);
                            const digits = cleanMobile.replace(/\D/g, '');
                            const last10 = digits.length >= 10 ? digits.slice(-10) : digits;

                            if (uhid) {
                                const personKey = `${last10 || cleanMobile}|${name.toLowerCase()}`;
                                const personGroup = batchPersonGroups.get(personKey);
                                if (personGroup && personGroup.uhids.size > 1) {
                                    pushFailure(
                                        `Possible duplicate person "${name}" with phone "${cleanMobile}" under multiple PatientIds (${Array.from(personGroup.uhids).join(', ')}) on rows ${personGroup.rowNums.join(', ')} — all matching rows rejected`,
                                    );
                                    continue;
                                }
                            }

                            const ageCheck = parsePatientAge(tv(rawRow.age));
                            if (!ageCheck.valid) {
                                pushFailure(`Invalid age "${rawRow.age}" (must be an integer between 0 and 120)`);
                                continue;
                            }

                            const regDateInput = tv(rawRow.registration_date) ?? tv(rawRow.date);
                            const regCheck = parseIsoDateOnly(regDateInput);
                            if (!regCheck.valid) {
                                pushFailure(`Invalid registration_date "${regDateInput}" (expected YYYY-MM-DD)`);
                                continue;
                            }
                            const registration_date = regCheck.date || new Date().toISOString().slice(0, 10);

                            const dobInput = tv(rawRow.dob);
                            const dobCheck = parseIsoDateOnly(dobInput);
                            if (!dobCheck.valid) {
                                pushFailure(`Invalid dob "${dobInput}" (expected YYYY-MM-DD)`);
                                continue;
                            }

                            // Match existing OP Desk patients: explicit uhid path vs auto-generated UHID path (shared mobiles allowed)
                            const phoneCandidates = [
                                ...(existingByMobile.get(cleanMobile) || []),
                                ...(last10 ? existingByMobile.get(last10) || [] : []),
                            ];

                            if (uhid) {
                                const existingUhidMatch = existingByUhid.get(uhid);
                                if (existingUhidMatch) {
                                    const sameName = normalizePatientName(existingUhidMatch.name).toLowerCase() === name.toLowerCase();
                                    const samePhone = phonesMatch(existingUhidMatch.mobile, cleanMobile);
                                    if (sameName && samePhone) {
                                        alreadyImported++;
                                    } else {
                                        pushFailure(
                                            `PatientId "${uhid}" conflicts with existing OP Desk patient "${existingUhidMatch.name}" (${existingUhidMatch.mobile}) — flagged for review`,
                                        );
                                    }
                                    continue;
                                }

                                const samePersonOtherUhid = phoneCandidates.find(
                                    (p) => normalizePatientName(p.name).toLowerCase() === name.toLowerCase() && p.uhid !== uhid,
                                );
                                if (samePersonOtherUhid) {
                                    pushFailure(
                                        `Conflicts with existing OP Desk patient "${samePersonOtherUhid.name}" (PatientId: ${samePersonOtherUhid.uhid}) matching name and phone under a different PatientId "${uhid}"`,
                                    );
                                    continue;
                                }
                            } else {
                                const mobileNameKey = `${last10 || cleanMobile}|${name.toLowerCase()}`;
                                const existingExact = phoneCandidates.find(
                                    (p) => normalizePatientName(p.name).toLowerCase() === name.toLowerCase(),
                                );
                                if (existingExact || seenMobileNameInBatch.has(mobileNameKey)) {
                                    alreadyImported++;
                                    continue;
                                }
                                seenMobileNameInBatch.add(mobileNameKey);
                            }

                            let assigned_doctor_id: string | undefined = undefined;
                            const explicitDoctorId = tv(rawRow.assigned_doctor_id);
                            if (explicitDoctorId && this.utils.isUuid(String(explicitDoctorId))) {
                                assigned_doctor_id = String(explicitDoctorId);
                            } else {
                                const docName = tv(rawRow.treatment_doctor);
                                if (docName) {
                                    const matched = doctorByName.get(normalizeDoctorKey(String(docName)));
                                    if (matched) assigned_doctor_id = matched;
                                }
                            }

                            const rawExtra = rawRow.extra_details;
                            const extra_details =
                                rawExtra && typeof rawExtra === 'object' && !Array.isArray(rawExtra) ? { ...rawExtra } : {};
                            if (externalPatientId && !extra_details.external_patient_id) {
                                extra_details.external_patient_id = externalPatientId;
                            }

                            const needsGeneratedUhid = !uhid;
                            const payload = this.utils.sanitizePayload({
                                clinic_id,
                                uhid: needsGeneratedUhid ? '__PENDING_UHID__' : uhid,
                                lead_id: tv(rawRow.lead_id),
                                name,
                                relation: tv(rawRow.relation),
                                marital_status: tv(rawRow.marital_status) ?? tv(rawRow.maritalStatus) ?? null,
                                gender: tv(rawRow.gender) || null,
                                dob: dobCheck.date,
                                age: ageCheck.age,
                                blood_group: tv(rawRow.blood_group) ?? tv(rawRow.bloodGroup),
                                aadhar: tv(rawRow.aadhar),
                                mobile: cleanMobile,
                                email: tv(rawRow.email),
                                house: tv(rawRow.house),
                                street: tv(rawRow.street) ?? tv(rawRow.address),
                                area: tv(rawRow.area),
                                city: tv(rawRow.city),
                                district: tv(rawRow.district),
                                state: tv(rawRow.state),
                                postal_code: tv(rawRow.postal_code) ?? tv(rawRow.postalCode),
                                location: tv(rawRow.location),
                                emergency_contact_name: tv(rawRow.emergency_contact_name),
                                emergency_contact_phone: tv(rawRow.emergency_contact_phone),
                                emergency_contact_relation: tv(rawRow.emergency_contact_relation),
                                assigned_doctor_id,
                                referral_doctor: tv(rawRow.referral_doctor) ?? tv(rawRow.referralDoctor),
                                registration_date,
                                status: tv(rawRow.status) ? String(tv(rawRow.status)).trim() : 'Active',
                                specialty: tv(rawRow.specialty) ? String(tv(rawRow.specialty)).trim() : 'general',
                                extra_details,
                            });

                            validRowsToInsert.push({ row: rowNum, needsGeneratedUhid, externalPatientId, payload });
                        }

                        // Allocate concurrency-safe internal UHIDs for rows requiring auto-generation
                        const allocateMissingUhids = async (items: typeof validRowsToInsert) => {
                            const needCount = items.filter((it) => it.needsGeneratedUhid).length;
                            if (needCount === 0) return;
                            const generated = await this.utils.allocateUhidBatch(supabase, needCount);
                            let gIdx = 0;
                            for (const it of items) {
                                if (it.needsGeneratedUhid) {
                                    it.payload.uhid = generated[gIdx++];
                                }
                            }
                        };

                        await allocateMissingUhids(validRowsToInsert);

                        // 6. Batch insert with UHID collision retry and row-level fallback if a DB constraint trips
                        let inserted = 0;
                        if (validRowsToInsert.length > 0) {
                            let batchErr: any = null;
                            for (let attempt = 0; attempt < 5; attempt++) {
                                const res = await supabase
                                    .from('opdesk_sakhi_clinic_patients')
                                    .insert(validRowsToInsert.map((item) => item.payload));
                                if (!res.error) {
                                    batchErr = null;
                                    inserted = validRowsToInsert.length;
                                    break;
                                }
                                batchErr = res.error;
                                if (this.utils.isUhidUniqueViolation(res.error) && validRowsToInsert.some((it) => it.needsGeneratedUhid) && attempt < 4) {
                                    await allocateMissingUhids(validRowsToInsert);
                                    continue;
                                }
                                break;
                            }

                            if (batchErr) {
                                this.logger.warn(`Bulk patient batch insert hit error (${batchErr.message}); falling back to row-by-row`);
                                for (const item of validRowsToInsert) {
                                    let rowErr: any = null;
                                    for (let attempt = 0; attempt < (item.needsGeneratedUhid ? 4 : 1); attempt++) {
                                        const res = await supabase
                                            .from('opdesk_sakhi_clinic_patients')
                                            .insert(item.payload);
                                        if (!res.error) {
                                            rowErr = null;
                                            inserted++;
                                            break;
                                        }
                                        rowErr = res.error;
                                        if (item.needsGeneratedUhid && this.utils.isUhidUniqueViolation(res.error) && attempt < 3) {
                                            item.payload.uhid = await this.utils.generateUhid(supabase);
                                            continue;
                                        }
                                        break;
                                    }

                                    if (rowErr) {
                                        const reason =
                                            rowErr.code === '23505'
                                                ? 'Database unique constraint conflict (duplicate PatientId in clinic)'
                                                : rowErr.message;
                                        failures.push({
                                            row: item.row,
                                            patientId: item.externalPatientId || item.payload.uhid || '',
                                            name: item.payload.name || '',
                                            phone: item.payload.mobile || '',
                                            reason,
                                        });
                                    }
                                }
                            }
                        }

                        if (inserted > 0) {
                            try {
                                const actor_id = TenantContext.getUserId();
                                await this.eventsQueue.add(
                                    DFO_EVENTS.PATIENT_BULK_IMPORTED,
                                    new PatientEvent(clinic_id, actor_id, 'bulk_import', {
                                        action: 'bulk_import_patients',
                                        inserted,
                                        alreadyImported,
                                        failed: failures.length,
                                    }),
                                    { attempts: 5, backoff: { type: 'exponential', delay: 1000 } },
                                );
                            } catch (queueErr: any) {
                                this.logger.warn(`Audit event enqueue failed after committing ${inserted} patients: ${queueErr?.message || queueErr}`);
                            }
                        }

                        return {
                            success: true,
                            data: {
                                inserted,
                                alreadyImported,
                                failed: failures.length,
                                failures,
                            },
                        };
                    } catch (error: any) {
                        if (error instanceof HttpException) throw error;
                        this.logger.error('POST /api/v1/clinics/patients/bulk', error);
                        throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
                    }
                }

        @Get(':id')
                    async getById(@Param('id') id: string) {
                    if(!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const orgClinicIds = await this.getOrgClinicIds(supabase);
                const { data, error } = await supabase.from('opdesk_sakhi_clinic_patients').select('*').eq('id', id).in('clinic_id', orgClinicIds).single();
                if (error?.code === 'PGRST116' || !data) throw new HttpException({ success: false, error: 'Patient not found' }, HttpStatus.NOT_FOUND);
                if (error) throw error;

                const { data: abhaData, error: abhaError } = await supabase
                    .from('opdesk_patient_abha')
                    .select('abha_number, abha_address, verification_status, is_active, verified_at')
                    .eq('patient_id', id)
                    .eq('is_active', true)
                    .single();

                data.abha = (!abhaError && abhaData) ? abhaData : null;

                return { success: true, data };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`GET /api/patients/${id}`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Get(':id/dashboard-metrics')
        async getPatientDashboardData(@Param('id') id: string) {
            if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            const supabase = this.supabaseService.getClient();

            try {
                const orgClinicIds = await this.getOrgClinicIds(supabase);
                // Fire all 4 requests in parallel to minimize latency (scoped to same organization)
                const [vitalsRes, allergiesRes, historyRes, treatmentsRes] = await Promise.all([
                    supabase.from('opdesk_sakhi_clinic_patient_vitals')
                        .select('vital_type, vital_value, recorded_at, clinic_id')
                        .eq('patient_id', id).in('clinic_id', orgClinicIds)
                        .order('recorded_at', { ascending: false }).limit(100),
                    supabase.from('opdesk_sakhi_clinic_allergies')
                        .select('allergy_name, severity, clinic_id')
                        .eq('patient_id', id).in('clinic_id', orgClinicIds),
                    supabase.from('opdesk_sakhi_clinic_medical_history')
                        .select('condition_name, status, clinic_id')
                        .eq('patient_id', id).in('clinic_id', orgClinicIds),
                    supabase.from('opdesk_sakhi_clinic_treatments')
                        .select('id, treatment_name, description, status, clinic_id, parent_treatment_id, cost, service_catalog_id, is_package_included')
                        .select('id, treatment_name, description, status, clinic_id, parent_treatment_id, cost, service_catalog_id, is_package_included, created_at, updated_at')
                        .eq('patient_id', id).in('clinic_id', orgClinicIds)
                        .in('status', ['PLANNED', 'IN_PROGRESS'])
                        .in('status', ['PLANNED', 'IN_PROGRESS', 'COMPLETED'])
                        .order('updated_at', { ascending: false })
                ]);

                const allTreatments = treatmentsRes.data || [];
                const ongoing = allTreatments.filter((t: any) => t.status === 'PLANNED' || t.status === 'IN_PROGRESS');
                const completed = allTreatments.filter((t: any) => t.status === 'COMPLETED');

                // Data Handling & Empty Fallbacks
                return {
                    success: true,
                    data: {
                        vitals: vitalsRes.data?.length ? vitalsRes.data : [{ vital_type: 'System', vital_value: 'No Vitals Logged' }],
                        allergies: allergiesRes.data?.length ? allergiesRes.data : [{ allergy_name: 'No Known Allergies [NKA]' }],
                        medicalHistory: historyRes.data?.length ? historyRes.data : [{ condition_name: 'No Prior Medical History' }],
                        ongoingTreatments: ongoing.length ? ongoing : [{ treatment_name: 'No Active Treatments' }],
                        completedTreatments: completed
                    }
                };
            } catch (error: any) {
                this.logger.error(`GET /api/patients/${id}/dashboard-metrics`, error);
                throw new HttpException('Parallel Fetch Failed', HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Post(':id/vitals')
        @Permissions('can_view_patients')
        async addVitals(@Param('id') id: string, @Body() body: any) {
            if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                await this.assertPatientInOrg(supabase, id);
                const items = Array.isArray(body)
                    ? body
                    : (Array.isArray(body?.vitals) ? body.vitals : [body]);

                const validPayloads = items
                    .map((item: any) => {
                        const vitalType = item?.vital_type ?? item?.type;
                        const vitalValue = item?.vital_value ?? item?.value;
                        if (!vitalType || vitalValue === undefined || vitalValue === null || String(vitalValue).trim() === '') {
                            return null;
                        }
                        return {
                            patient_id: id,
                            clinic_id: clinic_id,
                            appointment_id: item.appointment_id || body?.appointment_id || null,
                            vital_type: vitalType,
                            vital_value: String(vitalValue),
                            recorded_at: item.recorded_at || body?.recorded_at || new Date().toISOString()
                        };
                    })
                    .filter(Boolean);

                if (validPayloads.length === 0) {
                    throw new HttpException({ success: false, error: 'vital_type and value are required' }, HttpStatus.BAD_REQUEST);
                }

                const { data, error } = await supabase
                    .from('opdesk_sakhi_clinic_patient_vitals')
                    .insert(validPayloads)
                    .select();

                if (error) throw error;

                // Audit Log
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_UPDATED, new PatientEvent(
                    clinic_id,
                    TenantContext.getUserId(),
                    id,
                    { action: 'add_vitals', count: validPayloads.length }
                ));

                return { success: true, data: Array.isArray(body) || Array.isArray(body?.vitals) ? data : data?.[0] };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`POST /api/patients/${id}/vitals`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Delete(':id/vitals/:vitalId')
        @Permissions('can_view_patients')
        async deleteVitals(@Param('id') id: string, @Param('vitalId') vitalId: string) {
            if (!this.utils.isUuid(id) || !this.utils.isUuid(vitalId)) throw new HttpException({ success: false, error: 'Invalid id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const orgClinicIds = await this.utils.getOrgClinicIds(supabase);
                const { data: patientRow } = await supabase
                    .from('opdesk_sakhi_clinic_patients')
                    .select('id, clinic_id')
                    .eq('id', id)
                    .in('clinic_id', orgClinicIds)
                    .maybeSingle();

                if (!patientRow) {
                    throw new HttpException({ success: false, error: 'Patient not found in organization' }, HttpStatus.NOT_FOUND);
                }

                const { error } = await supabase.from('opdesk_sakhi_clinic_patient_vitals')
                    .delete()
                    .eq('id', vitalId)
                    .eq('patient_id', id);
                if (error) throw error;

                // Audit Log
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_UPDATED, new PatientEvent(
                    clinic_id,
                    TenantContext.getUserId(),
                    id,
                    { action: 'delete_vital', vital_id: vitalId }
                ));

                return { success: true, message: 'Vitals record deleted' };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`DELETE /api/patients/${id}/vitals/${vitalId}`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Post(':id/allergies')
        @Permissions('can_view_patients')
        async addAllergy(@Param('id') id: string, @Body() body: any) {
            if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                if (!body?.allergy_name) {
                    throw new HttpException({ success: false, error: 'allergy_name is required' }, HttpStatus.BAD_REQUEST);
                }
                await this.assertPatientInOrg(supabase, id);

                const payload = {
                    patient_id: id,
                    clinic_id,
                    appointment_id: body.appointment_id || null,
                    allergy_name: body.allergy_name,
                    severity: body.severity || 'MEDIUM',
                    reaction: body.reaction || null
                };

                const { data, error } = await supabase.from('opdesk_sakhi_clinic_allergies').insert(payload).select().single();
                if (error) throw error;

                // Audit Log
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_UPDATED, new PatientEvent(
                    clinic_id,
                    TenantContext.getUserId(),
                    id,
                    { action: 'add_allergy', allergy_name: body.allergy_name }
                ));

                return { success: true, data };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`POST /api/patients/${id}/allergies`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Patch(':id/allergies/:allergyId')
        @Permissions('can_view_patients')
        async updateAllergy(@Param('id') id: string, @Param('allergyId') allergyId: string, @Body() body: any) {
            if (!this.utils.isUuid(id) || !this.utils.isUuid(allergyId)) throw new HttpException({ success: false, error: 'Invalid id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const updates: any = {};
                if (body.severity) updates.severity = body.severity;
                if (body.reaction !== undefined) updates.reaction = body.reaction;

                if (Object.keys(updates).length === 0) {
                    return { success: true, message: 'No updates provided' };
                }

                const orgClinicIds = await this.assertPatientInOrg(supabase, id);
                const { data, error } = await supabase.from('opdesk_sakhi_clinic_allergies')
                    .update(updates)
                    .eq('id', allergyId)
                    .eq('patient_id', id)
                    .in('clinic_id', orgClinicIds)
                    .select().single();
                if (error) throw error;

                // Audit Log
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_UPDATED, new PatientEvent(
                    clinic_id,
                    TenantContext.getUserId(),
                    id,
                    { action: 'update_allergy', allergy_id: allergyId, severity: body.severity }
                ));

                return { success: true, data };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`PATCH /api/patients/${id}/allergies/${allergyId}`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Delete(':id/allergies/:allergyId')
        @Permissions('can_view_patients')
        async deleteAllergy(@Param('id') id: string, @Param('allergyId') allergyId: string) {
            if (!this.utils.isUuid(id) || !this.utils.isUuid(allergyId)) throw new HttpException({ success: false, error: 'Invalid id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const orgClinicIds = await this.assertPatientInOrg(supabase, id);
                const { error } = await supabase.from('opdesk_sakhi_clinic_allergies')
                    .delete()
                    .eq('id', allergyId)
                    .eq('patient_id', id)
                    .in('clinic_id', orgClinicIds);
                if (error) throw error;

                // Audit Log
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_UPDATED, new PatientEvent(
                    clinic_id,
                    TenantContext.getUserId(),
                    id,
                    { action: 'delete_allergy', allergy_id: allergyId }
                ));

                return { success: true, message: 'Allergy deleted' };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`DELETE /api/patients/${id}/allergies/${allergyId}`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Post(':id/medical-history')
        @Permissions('can_view_patients')
        async addMedicalHistory(@Param('id') id: string, @Body() body: any) {
            if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                if (!body?.condition_name) {
                    throw new HttpException({ success: false, error: 'condition_name is required' }, HttpStatus.BAD_REQUEST);
                }
                const orgClinicIds = await this.assertPatientInOrg(supabase, id);

                // Check for duplicate active conditions
                const { data: existingConditions } = await supabase.from('opdesk_sakhi_clinic_medical_history')
                    .select('id')
                    .eq('patient_id', id)
                    .in('clinic_id', orgClinicIds)
                    .eq('condition_name', body.condition_name)
                    .eq('status', 'ACTIVE');

                if (existingConditions && existingConditions.length > 0) {
                    return { success: true, message: 'Patient already has an active condition with this name', data: existingConditions[0] };
                }

                const payload = {
                    patient_id: id,
                    clinic_id,
                    appointment_id: body.appointment_id || null,
                    condition_name: body.condition_name,
                    status: body.status || 'ACTIVE',
                    diagnosis_date: body.diagnosis_date || null
                };

                const { data, error } = await supabase.from('opdesk_sakhi_clinic_medical_history').insert(payload).select().single();
                if (error) throw error;

                // Audit Log
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_UPDATED, new PatientEvent(
                    clinic_id,
                    TenantContext.getUserId(),
                    id,
                    { action: 'add_medical_history', condition_name: body.condition_name }
                ));

                return { success: true, data };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`POST /api/patients/${id}/medical-history`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Delete(':id/medical-history/:historyId')
        @Permissions('can_view_patients')
        async deleteMedicalHistory(@Param('id') id: string, @Param('historyId') historyId: string) {
            if (!this.utils.isUuid(id) || !this.utils.isUuid(historyId)) throw new HttpException({ success: false, error: 'Invalid id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const orgClinicIds = await this.assertPatientInOrg(supabase, id);
                const { error } = await supabase.from('opdesk_sakhi_clinic_medical_history')
                    .delete()
                    .eq('id', historyId)
                    .eq('patient_id', id)
                    .in('clinic_id', orgClinicIds);
                if (error) throw error;

                // Audit Log
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_UPDATED, new PatientEvent(
                    clinic_id,
                    TenantContext.getUserId(),
                    id,
                    { action: 'delete_medical_history', history_id: historyId }
                ));

                return { success: true, message: 'Medical history deleted' };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`DELETE /api/patients/${id}/medical-history/${historyId}`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Patch(':id/medical-history/:historyId/resolve')
        @Permissions('can_view_patients')
        async resolveMedicalHistory(@Param('id') id: string, @Param('historyId') historyId: string) {
            if (!this.utils.isUuid(id) || !this.utils.isUuid(historyId)) throw new HttpException({ success: false, error: 'Invalid id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const orgClinicIds = await this.assertPatientInOrg(supabase, id);
                const { data, error } = await supabase.from('opdesk_sakhi_clinic_medical_history')
                    .update({ status: 'RESOLVED' })
                    .eq('id', historyId)
                    .eq('patient_id', id)
                    .in('clinic_id', orgClinicIds)
                    .select().single();
                if (error) throw error;

                // Audit Log
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_UPDATED, new PatientEvent(
                    clinic_id,
                    TenantContext.getUserId(),
                    id,
                    { action: 'resolve_medical_history', history_id: historyId }
                ));

                return { success: true, data };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`PATCH /api/patients/${id}/medical-history/${historyId}/resolve`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Get(':id/timeline')
        async getTimeline(
            @Param('id') id: string,
            @Query('page') page = '1',
            @Query('limit') limit = '20',
            @Query('types') types ?: string
        ) {
            if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const pageNum = parseInt(page, 10) || 1;
                const limitNum = parseInt(limit, 10) || 20;
                const from = (pageNum - 1) * limitNum;
                const to = from + limitNum - 1;

                const orgClinicIds = await this.getOrgClinicIds(supabase);
                let query = supabase.from('opdesk_sakhi_clinic_patient_timeline_view').select('*', { count: 'exact' })
                    .eq('patient_id', id)
                    .in('clinic_id', orgClinicIds);

                if (types) {
                    const typeArray = types.split(',').map(t => t.trim().toUpperCase());
                    if (typeArray.length > 0) {
                        query = query.in('event_type', typeArray);
                    }
                }

                const { data, count, error } = await query
                    .order('event_date', { ascending: false })
                    .range(from, to);

                if (error) throw error;

                let merged = [...(data ?? [])];
                const includeConsultations = !types || types.split(',').map(t => t.trim().toUpperCase()).includes('CONSULTATION');
                if (includeConsultations && pageNum === 1) {
                    const { data: patientNotes } = await supabase
                        .from('opdesk_sakhi_clinic_patient_notes')
                        .select('id, patient_id, clinic_id, author_id, appointment_id, note, created_at')
                        .eq('patient_id', id)
                        .in('clinic_id', orgClinicIds)
                        .order('created_at', { ascending: false })
                        .limit(50);

                    const existingIds = new Set(merged.map((e: any) => e.id));
                    for (const n of patientNotes || []) {
                        if (!existingIds.has(n.id)) {
                            merged.push({
                                id: n.id,
                                patient_id: n.patient_id,
                                clinic_id: n.clinic_id,
                                event_type: 'CONSULTATION',
                                event_date: n.created_at,
                                description: n.note,
                                appointment_id: n.appointment_id,
                                author_id: n.author_id,
                            });
                        }
                    }
                    merged.sort((a: any, b: any) => new Date(b.event_date || 0).getTime() - new Date(a.event_date || 0).getTime());
                }

                return { success: true, data: merged, pagination: { page: pageNum, limit: limitNum, total: Math.max(count ?? 0, merged.length) } };
            } catch (error: any) {
                this.logger.error(`GET /api/patients/${id}/timeline`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Patch(':id')
        @Permissions('can_manage_schedule')
        async update(@Param('id') id: string, @Body() body: any) {
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            const tv = this.utils.toValue.bind(this.utils);
            try {
                const mobile = tv(body.mobile) ?? tv(body.phone);
                const updatedName = tv(body.name);

                // If both name and mobile are being set, check for exact duplicates (same name + same mobile)
                // to prevent accidentally creating a carbon-copy patient via update.
                if (mobile && updatedName) {
                    const orgClinicIds = await this.getOrgClinicIds(supabase);
                    const normalizedName = String(updatedName).trim().replace(/\s+/g, ' ');
                    const { data: dupeCheck } = await supabase
                        .from('opdesk_sakhi_clinic_patients').select('id').in('clinic_id', orgClinicIds).eq('mobile', mobile).ilike('name', normalizedName).neq('id', id).limit(1);
                    if (dupeCheck && dupeCheck.length > 0) {
                        throw new HttpException({ success: false, error: 'Another patient with this exact name and mobile number already exists' }, HttpStatus.CONFLICT);
                    }
                }
                const sanitized = this.utils.sanitizePayload({
                    lead_id: tv(body.lead_id), name: tv(body.name), mobile,
                    relation: tv(body.relation), marital_status: tv(body.marital_status) ?? tv(body.maritalStatus),
                    gender: tv(body.gender), dob: tv(body.dob), age: tv(body.age),
                    blood_group: tv(body.blood_group) ?? tv(body.bloodGroup), aadhar: tv(body.aadhar),
                    email: tv(body.email), house: tv(body.house), street: tv(body.street) ?? tv(body.address),
                    area: tv(body.area), city: tv(body.city), district: tv(body.district), state: tv(body.state),
                    postal_code: tv(body.postal_code) ?? tv(body.postalCode),
                    location: tv(body.location),
                    emergency_contact_name: tv(body.emergency_contact_name),
                    emergency_contact_phone: tv(body.emergency_contact_phone),
                    emergency_contact_relation: tv(body.emergency_contact_relation),
                    assigned_doctor_id: tv(body.assigned_doctor_id),
                    referral_doctor: tv(body.referral_doctor) ?? tv(body.referralDoctor),
                    registration_date: tv(body.registration_date) ?? tv(body.date), status: tv(body.status),
                });
                delete (sanitized as any).id;
                delete (sanitized as any).uhid;
                delete (sanitized as any).created_at;
                delete (sanitized as any).clinic_id; // don't allow changing clinic_id

                const orgClinicIds = await this.getOrgClinicIds(supabase);
                const { data: existingPatient } = await supabase
                    .from('opdesk_sakhi_clinic_patients')
                    .select('id, clinic_id')
                    .eq('id', id)
                    .in('clinic_id', orgClinicIds)
                    .maybeSingle();
                if (!existingPatient) throw new HttpException({ success: false, error: 'Patient not found' }, HttpStatus.NOT_FOUND);

                const { data, error } = await supabase.from('opdesk_sakhi_clinic_patients').update(sanitized).eq('id', id).in('clinic_id', orgClinicIds).select().single();
                if (error?.code === 'PGRST116') throw new HttpException({ success: false, error: 'Patient not found' }, HttpStatus.NOT_FOUND);
                if (error) throw error;

                const actor_id = TenantContext.getUserId();
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_UPDATED, new PatientEvent(
                    clinic_id, actor_id, id, {
                    action: 'update_patient',
                    origin_clinic_id: existingPatient.clinic_id,
                    acting_clinic_id: clinic_id,
                    cross_branch: existingPatient.clinic_id !== clinic_id,
                }
                ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

                return { success: true, data };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                // Handle DB unique constraint violation gracefully
                if (error?.code === '23505') {
                    this.logger.warn('DB unique constraint hit on mobile update — constraint needs to be dropped for family member support', { clinic_id, id });
                    throw new HttpException({ success: false, error: 'A patient with this mobile number already exists. To allow shared numbers, the database constraint must be updated.' }, HttpStatus.CONFLICT);
                }
                this.logger.error(`PATCH /api/patients/${id}`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Get(':id/appointments')
        async getPatientAppointments(@Param('id') id: string) {
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const orgClinicIds = await this.getOrgClinicIds(supabase);
                const { data, error } = await supabase.from('opdesk_sakhi_clinic_appointments').select('*').eq('patient_id', id).in('clinic_id', orgClinicIds).order('appointment_date', { ascending: false });
                if (error) throw error;
                return { success: true, data };
            } catch (error: any) {
                this.logger.error(`GET /api/patients/${id}/appointments`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Get(':id/clinical-notes')
        async getClinicalNotes(@Param('id') id: string) {
            if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const orgClinicIds = await this.getOrgClinicIds(supabase);
                const { data, error } = await supabase
                    .from('opdesk_sakhi_clinic_patient_notes')
                    .select('id, patient_id, author_id, appointment_id, note, created_at, clinic_id')
                    .eq('patient_id', id)
                    .in('clinic_id', orgClinicIds)
                    .order('created_at', { ascending: false });
                if (error) throw error;

                const notes = data ?? [];
                const apptIds = Array.from(new Set(notes.map((n: any) => n.appointment_id).filter(Boolean)));
                let apptMap = new Map<string, any>();
                if (apptIds.length > 0) {
                    const { data: appts } = await supabase
                        .from('opdesk_sakhi_clinic_appointments')
                        .select('id, appointment_date, start_time, doctor_name_snapshot, status, type')
                        .in('id', apptIds);
                    for (const a of appts || []) {
                        apptMap.set(a.id, a);
                    }
                }

                const enriched = notes.map((n: any) => ({
                    ...n,
                    appointment: n.appointment_id ? apptMap.get(n.appointment_id) || null : null,
                }));
                return { success: true, data: enriched };
            } catch (error: any) {
                this.logger.error(`GET /api/patients/${id}/clinical-notes`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Post(':id/clinical-notes')
        @Permissions('can_write_clinical_notes')
        async createClinicalNote(@Param('id') id: string, @Body() body: any) {
            if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                if (!body?.note) throw new HttpException({ success: false, error: 'note is required' }, HttpStatus.BAD_REQUEST);
                await this.assertPatientInOrg(supabase, id);
                const appointment_id = this.utils.isUuid(body?.appointment_id) ? body.appointment_id : null;
                const payload = this.utils.sanitizePayload({
                    clinic_id,
                    patient_id: id,
                    author_id: this.utils.isUuid(body?.doctor_id) ? body.doctor_id : null,
                    appointment_id,
                    note: body.note,
                });
                const { data, error } = await supabase.from('opdesk_sakhi_clinic_patient_notes').insert(payload).select().single();
                if (error) throw error;

                const actor_id = TenantContext.getUserId();
                try {
                    await this.eventsQueue.add(DFO_EVENTS.PATIENT_NOTE_CREATED, new PatientEvent(
                        clinic_id, actor_id, id, { action: 'create_clinical_note', note_id: data.id, appointment_id }
                    ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });
                } catch (queueErr: any) {
                    this.logger.warn(`Failed to queue PATIENT_NOTE_CREATED event (Redis unavailable): ${queueErr?.message}`);
                }

                return { success: true, data };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`POST /api/patients/${id}/clinical-notes`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Get(':id/notes')
        async getNotes(@Param('id') id: string) {
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const orgClinicIds = await this.getOrgClinicIds(supabase);
                const { data, error } = await supabase.from('opdesk_sakhi_clinical_notes').select('*').eq('patient_id', id).in('clinic_id', orgClinicIds).order('created_at', { ascending: false });
                if (error) throw error;
                return { success: true, data };
            } catch (error: any) {
                this.logger.error(`GET /api/patients/${id}/notes`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Post(':id/notes')
        @Permissions('can_write_clinical_notes')
        async createNote(@Param('id') id: string, @Body() body: any) {
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                if (!body?.doctor_id) throw new HttpException({ success: false, error: 'doctor_id is required' }, HttpStatus.BAD_REQUEST);
                await this.assertPatientInOrg(supabase, id);
                const payload = this.utils.sanitizePayload({ clinic_id, patient_id: id, doctor_id: body.doctor_id, appointment_id: body.appointment_id, subjective: body.subjective, objective: body.objective, assessment: body.assessment, plan: body.plan });
                const { data, error } = await supabase.from('opdesk_sakhi_clinical_notes').insert(payload).select().single();
                if (error) throw error;

                const actor_id = TenantContext.getUserId();
                await this.eventsQueue.add(DFO_EVENTS.PATIENT_NOTE_CREATED, new PatientEvent(
                    clinic_id, actor_id, id, { action: 'create_structured_note', note_id: data.id }
                ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

                return { success: true, data };
            } catch (error: any) {
                if (error instanceof HttpException) throw error;
                this.logger.error(`POST /api/patients/${id}/notes`, error);
                throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
            }
        }

        @Put(':id/notes/:noteId')
        @Permissions('can_write_clinical_notes')
        async updateNote(@Param('id') id: string, @Param('noteId') noteId: string, @Body() body: any) {
            const clinic_id = TenantContext.getClinicId();
            if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

            const supabase = this.supabaseService.getClient();
            try {
                const actor_id = TenantContext.getUserId();

                const orgClinicIds = await this.getOrgClinicIds(supabase);
                // Fetch original note for compliance checks (within same org)
                const { data: originalNote, error: fetchError } = await supabase.from('opdesk_sakhi_clinical_notes')
                    .select('doctor_id, created_at, clinic_id')
                    .eq('id', noteId)
                    .eq('patient_id', id)
                    .in('clinic_id', orgClinicIds)
                    .single();

                if (fetchError || !originalNote) {
                    throw new HttpException({ success: false, error: 'Note not found' }, HttpStatus.NOT_FOUND);
                }

                // Auth Check
                if (originalNote.doctor_id !== actor_id) {
                    throw new HttpException({ success: false, error: 'Unauthorized to edit this note' }, HttpStatus.FORBIDDEN);
                }

                    // Time Limit Check (48 hours)
                    const hoursSinceCreation = (new Date().getTime() - new Date(originalNote.created_at).getTime()) / (1000 * 60 * 60);
                    if (hoursSinceCreation > 48) {
                        throw new HttpException({ success: false, error: 'Note is locked and cannot be edited after 48 hours' }, HttpStatus.FORBIDDEN);
                    }

                    const payload = this.utils.sanitizePayload({ subjective: body.subjective, objective: body.objective, assessment: body.assessment, plan: body.plan, updated_at: new Date().toISOString() });

                    const { data, error } = await supabase.from('opdesk_sakhi_clinical_notes')
                        .update(payload)
                        .eq('id', noteId)
                        .eq('patient_id', id)
                        .in('clinic_id', orgClinicIds)
                        .select().single();
                    if (error) throw error;

                    await this.eventsQueue.add(DFO_EVENTS.PATIENT_NOTE_UPDATED, new PatientEvent(
                        clinic_id, actor_id, id, { action: 'update_structured_note', note_id: noteId }
                    ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

                    return { success: true, data };
                } catch (error: any) {
                    if (error instanceof HttpException) throw error;
                    this.logger.error(`PUT /api/patients/${id}/notes/${noteId}`, error);
                    throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
                }
            }

        @Delete(':id/notes/:noteId')
            @Permissions('can_write_clinical_notes')
            async deleteNote(@Param('id') id: string, @Param('noteId') noteId: string) {
                const clinic_id = TenantContext.getClinicId();
                if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

                const supabase = this.supabaseService.getClient();
                try {
                    const actor_id = TenantContext.getUserId();

                    const orgClinicIds = await this.getOrgClinicIds(supabase);
                    // Fetch original note for auth check (within same org)
                    const { data: originalNote, error: fetchError } = await supabase.from('opdesk_sakhi_clinical_notes')
                        .select('doctor_id')
                        .eq('id', noteId)
                        .eq('patient_id', id)
                        .in('clinic_id', orgClinicIds)
                        .single();

                    if (fetchError || !originalNote) {
                        throw new HttpException({ success: false, error: 'Note not found' }, HttpStatus.NOT_FOUND);
                    }

                    // Auth Check
                    if (originalNote.doctor_id !== actor_id) {
                        throw new HttpException({ success: false, error: 'Unauthorized to delete this note' }, HttpStatus.FORBIDDEN);
                    }

                    // Soft delete
                    const { error } = await supabase.from('opdesk_sakhi_clinical_notes')
                        .update({ status: 'DELETED', updated_at: new Date().toISOString() })
                        .eq('id', noteId)
                        .eq('patient_id', id)
                        .in('clinic_id', orgClinicIds);
                    if (error) throw error;

                    await this.eventsQueue.add(DFO_EVENTS.PATIENT_NOTE_DELETED, new PatientEvent(
                        clinic_id, actor_id, id, { action: 'delete_structured_note', note_id: noteId }
                    ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

                    return { success: true };
                } catch (error: any) {
                    if (error instanceof HttpException) throw error;
                    this.logger.error(`DELETE /api/patients/${id}/notes/${noteId}`, error);
                    throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
                }
            }

            @Get(':id/treatments')
            async getTreatments(@Param('id') id: string) {
                if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
                const clinic_id = TenantContext.getClinicId();
                if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

                const supabase = this.supabaseService.getClient();
                try {
                    const orgClinicIds = await this.getOrgClinicIds(supabase);
                    const { data, error } = await supabase.from('opdesk_sakhi_clinic_treatments')
                        .select('*')
                        .eq('patient_id', id)
                        .in('clinic_id', orgClinicIds)
                        .order('created_at', { ascending: false });
                    if (error) throw error;
                    return { success: true, data };
                } catch (error: any) {
                    this.logger.error(`GET /api/patients/${id}/treatments`, error);
                    throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
                }
            }

            @Post(':id/treatments')
            @Permissions('can_write_clinical_notes')
            async createTreatment(@Param('id') id: string, @Body() body: any) {
                const clinic_id = TenantContext.getClinicId();
                if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

                const supabase = this.supabaseService.getClient();
                try {
                    const orgClinicIds = await this.assertPatientInOrg(supabase, id);
                    const { organizationId } = await this.utils.getOrgClinicScope(supabase);
                    const isPackageIncluded = Boolean(body?.is_package_included);

                    let resolvedName = body?.treatment_name ? String(body.treatment_name).trim() : '';
                    let resolvedCost: number | null = body?.cost !== undefined && body?.cost !== null ? Number(body.cost) : null;
                    let resolvedCategory = body?.service_type || 'Treatment';
                    let resolvedTaxPct = 0;
                    let isBillable = true;
                    const catalogId = this.utils.isUuid(body?.service_catalog_id) ? body.service_catalog_id : null;

                    if (catalogId && organizationId) {
                        const { data: catItem } = await supabase
                            .from('opdesk_org_service_catalog')
                            .select('id, service_name, service_type, service_cost, tax_pct, is_billable')
                            .eq('id', catalogId)
                            .eq('organization_id', organizationId)
                            .eq('is_active', true)
                            .maybeSingle();

                        if (!catItem) {
                            throw new HttpException({ success: false, error: 'Catalog service not found in organization' }, HttpStatus.BAD_REQUEST);
                        }
                        resolvedName = catItem.service_name;
                        resolvedCategory = catItem.service_type || 'Treatment';
                        resolvedTaxPct = Number(catItem.tax_pct || 0);
                        isBillable = catItem.is_billable !== false;
                        resolvedCost = isPackageIncluded ? 0 : Number(catItem.service_cost || 0);
                    } else if (isPackageIncluded) {
                        resolvedCost = 0;
                    }

                    if (!resolvedName) {
                        throw new HttpException({ success: false, error: 'treatment_name or service_catalog_id is required' }, HttpStatus.BAD_REQUEST);
                    }

                    // Parent Validation (allow linking to a parent treatment in another branch of the SAME org)
                    let parentTreatmentName: string | null = null;
                    if (this.utils.isUuid(body.parent_treatment_id)) {
                        const { data: parent, error: parentError } = await supabase.from('opdesk_sakhi_clinic_treatments')
                            .select('id, treatment_name')
                            .eq('id', body.parent_treatment_id)
                            .eq('patient_id', id)
                            .in('clinic_id', orgClinicIds)
                            .single();

                        if (parentError || !parent) {
                            throw new HttpException({ success: false, error: 'Invalid parent_treatment_id: Treatment not found or belongs to another patient' }, HttpStatus.BAD_REQUEST);
                        }
                        parentTreatmentName = parent.treatment_name || null;
                    }

                    const payload = this.utils.sanitizePayload({
                        clinic_id,
                        patient_id: id,
                        doctor_id: this.utils.isUuid(body.doctor_id) ? body.doctor_id : TenantContext.getUserId(),
                        treatment_name: resolvedName,
                        description: body.description,
                        status: body.status || 'PLANNED',
                        cost: resolvedCost,
                        service_catalog_id: catalogId,
                        is_package_included: isPackageIncluded,
                        parent_treatment_id: this.utils.isUuid(body.parent_treatment_id) ? body.parent_treatment_id : null
                    });

                    const { data, error } = await supabase.from('opdesk_sakhi_clinic_treatments').insert(payload).select().single();
                    if (error) throw error;

                    // Auto-push 1-to-1 row into billing_ledger (₹0 'paid' for package-included items, 'unpaid' for billable items)
                    if (isBillable && (isPackageIncluded || (resolvedCost !== null && resolvedCost > 0))) {
                        try {
                            const { data: patientRow } = await supabase
                                .from('opdesk_sakhi_clinic_patients')
                                .select('name')
                                .eq('id', id)
                                .maybeSingle();

                            const unitPrice = isPackageIncluded ? 0 : Number(resolvedCost);
                            const lineTotal = isPackageIncluded ? 0 : Math.round(unitPrice * (1 + resolvedTaxPct / 100) * 100) / 100;
                            const billDate = new Date().toISOString().slice(0, 10);
                            let invoiceNumber = `INV-${Date.now().toString().slice(-6)}`;
                            try {
                                const { data: seqInv, error: seqErr } = await supabase.rpc('next_daily_invoice_seq', {
                                    p_clinic_id: clinic_id,
                                    p_bill_date: billDate,
                                });
                                if (!seqErr && seqInv) {
                                    invoiceNumber = seqInv as string;
                                }
                            } catch {
                                // Fallback to timestamp invoice number above
                            }
                            await supabase.from('billing_ledger').insert({
                                clinic_id,
                                treatment_id: data.id,
                                doctor_id: data.doctor_id || null,
                                invoice_number: invoiceNumber,
                                patient_id: id,
                                patient_name: patientRow?.name || 'Patient',
                                service_name: resolvedName,
                                category: resolvedCategory,
                                quantity: 1,
                                unit_price: unitPrice,
                                discount_pct: 0,
                                tax_pct: isPackageIncluded ? 0 : resolvedTaxPct,
                                line_total: lineTotal,
                                paid_amount: 0,
                                bill_date: billDate,
                                status: isPackageIncluded ? 'paid' : 'unpaid',
                                notes: isPackageIncluded
                                    ? (parentTreatmentName ? `[Included in Package: ${parentTreatmentName}]` : '[Included in Package]')
                                    : null,
                                updated_at: new Date().toISOString(),
                            });
                        } catch (billErr: any) {
                            this.logger.warn(`Auto-billing sync skipped for treatment ${data.id}: ${billErr?.message}`);
                        }
                    }

                    const actor_id = TenantContext.getUserId();
                    await this.eventsQueue.add(DFO_EVENTS.TREATMENT_CREATED, new PatientEvent(
                        clinic_id, actor_id, id, { action: 'create_treatment', treatment_id: data.id, service_catalog_id: catalogId, is_package_included: isPackageIncluded }
                    ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

                    return { success: true, data };
                } catch (error: any) {
                    if (error instanceof HttpException) throw error;
                    this.logger.error(`POST /api/patients/${id}/treatments`, error);
                    throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
                }
            }

            @Put(':id/treatments/:treatmentId')
            @Permissions('can_write_clinical_notes')
            async updateTreatment(@Param('id') id: string, @Param('treatmentId') treatmentId: string, @Body() body: any) {
                const clinic_id = TenantContext.getClinicId();
                if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

                const supabase = this.supabaseService.getClient();
                try {
                    // State Machine Validation (scoped to same organization for cross-branch continuity)
                    const orgClinicIds = await this.getOrgClinicIds(supabase);
                    const { data: existing, error: existingError } = await supabase.from('opdesk_sakhi_clinic_treatments')
                        .select('status, clinic_id')
                        .eq('id', treatmentId)
                        .eq('patient_id', id)
                        .in('clinic_id', orgClinicIds)
                        .single();

                    if (existingError || !existing) {
                        throw new HttpException({ success: false, error: 'Treatment not found' }, HttpStatus.NOT_FOUND);
                    }

                    if (existing.status === 'COMPLETED' && body.status && body.status !== 'COMPLETED') {
                        throw new HttpException({ success: false, error: 'Cannot change status of a completed treatment' }, HttpStatus.BAD_REQUEST);
                    }
                    if (existing.status === 'CANCELLED' && body.status && body.status !== 'CANCELLED') {
                        throw new HttpException({ success: false, error: 'Cannot change status of a cancelled treatment' }, HttpStatus.BAD_REQUEST);
                    }

                    let openChildren: any[] = [];
                    if (body.status === 'COMPLETED') {
                        const { data: childrenData } = await supabase
                            .from('opdesk_sakhi_clinic_treatments')
                            .select('id, treatment_name, status, clinic_id')
                            .eq('parent_treatment_id', treatmentId)
                            .eq('patient_id', id)
                            .in('clinic_id', orgClinicIds)
                            .in('status', ['PLANNED', 'IN_PROGRESS']);
                        openChildren = childrenData || [];
                        if (openChildren.length > 0 && body.cascade_children !== true) {
                            return {
                                success: true,
                                requires_confirmation: true,
                                code: 'OPEN_CHILD_TREATMENTS',
                                message: `This treatment has ${openChildren.length} open sub-treatment(s). Confirm to mark them COMPLETED as well.`,
                                open_children: openChildren,
                            };
                        }
                    }

                    // Check linked billing_ledger row for paid/partial protection
                    let linkedLedger: any = null;
                    try {
                        const { data: ledgerRow } = await supabase
                            .from('billing_ledger')
                            .select('id, status, unit_price, tax_pct, discount_pct, quantity, notes')
                            .eq('treatment_id', treatmentId)
                            .maybeSingle();
                        linkedLedger = ledgerRow || null;
                    } catch {
                        linkedLedger = null;
                    }

                    const isLedgerPaidOrPartial = linkedLedger && (linkedLedger.status === 'paid' || linkedLedger.status === 'partial');
                    if (isLedgerPaidOrPartial && (body.treatment_name !== undefined || body.cost !== undefined)) {
                        throw new HttpException(
                            { success: false, error: 'Cannot modify treatment name or cost after payment has been recorded in Billing.' },
                            HttpStatus.CONFLICT,
                        );
                    }

                    const payload = this.utils.sanitizePayload({
                        treatment_name: body.treatment_name,
                        description: body.description,
                        status: body.status,
                        cost: body.cost,
                        updated_at: new Date().toISOString()
                    });

                    const { data, error } = await supabase.from('opdesk_sakhi_clinic_treatments')
                        .update(payload)
                        .eq('id', treatmentId)
                        .eq('patient_id', id)
                        .in('clinic_id', orgClinicIds)
                        .select().single();
                    if (error) throw error;

                    // Sync linked billing_ledger row
                    if (linkedLedger) {
                        try {
                            if (body.status === 'CANCELLED') {
                                if (linkedLedger.status === 'unpaid' || Number(linkedLedger.line_total || 0) === 0) {
                                    await supabase
                                        .from('billing_ledger')
                                        .update({ status: 'void', updated_at: new Date().toISOString() })
                                        .eq('id', linkedLedger.id);
                                } else if (isLedgerPaidOrPartial) {
                                    const flagNote = [linkedLedger.notes, '[Treatment Cancelled - Refund/Void Review Needed]'].filter(Boolean).join(' | ');
                                    await supabase
                                        .from('billing_ledger')
                                        .update({ notes: flagNote, updated_at: new Date().toISOString() })
                                        .eq('id', linkedLedger.id);
                                }
                            } else if (linkedLedger.status === 'unpaid' && (body.treatment_name !== undefined || body.cost !== undefined)) {
                                const newUnitPrice = body.cost !== undefined ? Number(body.cost) : Number(linkedLedger.unit_price || 0);
                                const qty = Number(linkedLedger.quantity || 1);
                                const disc = Number(linkedLedger.discount_pct || 0);
                                const tax = Number(linkedLedger.tax_pct || 0);
                                const newLineTotal = Math.round(qty * newUnitPrice * (1 - disc / 100) * (1 + tax / 100) * 100) / 100;
                                await supabase
                                    .from('billing_ledger')
                                    .update({
                                        service_name: data.treatment_name,
                                        unit_price: newUnitPrice,
                                        line_total: newLineTotal,
                                        updated_at: new Date().toISOString(),
                                    })
                                    .eq('id', linkedLedger.id);
                            }
                        } catch (syncErr: any) {
                            this.logger.warn(`Billing ledger sync on updateTreatment failed: ${syncErr?.message}`);
                        }
                    }

                    if (body.status === 'COMPLETED' && body.cascade_children === true && openChildren.length > 0) {
                        const childIds = openChildren.map((c: any) => c.id);
                        await supabase.from('opdesk_sakhi_clinic_treatments')
                            .update({ status: 'COMPLETED', updated_at: new Date().toISOString() })
                            .in('id', childIds)
                            .eq('patient_id', id)
                            .in('clinic_id', orgClinicIds);
                    }

                    const actor_id = TenantContext.getUserId();
                    await this.eventsQueue.add(DFO_EVENTS.TREATMENT_UPDATED, new PatientEvent(
                        clinic_id, actor_id, id, {
                        action: 'update_treatment',
                        treatment_id: treatmentId,
                        origin_clinic_id: existing.clinic_id,
                        acting_clinic_id: clinic_id,
                        cross_branch: existing.clinic_id !== clinic_id,
                    }
                    ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

                    return { success: true, data };
                } catch (error: any) {
                    if (error instanceof HttpException) throw error;
                    this.logger.error(`PUT /api/patients/${id}/treatments/${treatmentId}`, error);
                    throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
                }
            }

            @Delete(':id/treatments/:treatmentId')
            @Permissions('can_write_clinical_notes')
            async deleteTreatment(@Param('id') id: string, @Param('treatmentId') treatmentId: string) {
                const clinic_id = TenantContext.getClinicId();
                if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

                const supabase = this.supabaseService.getClient();
                try {
                    const orgClinicIds = await this.getOrgClinicIds(supabase);
                    // Soft delete (within same org)
                    const { error } = await supabase.from('opdesk_sakhi_clinic_treatments')
                        .update({ status: 'CANCELLED', updated_at: new Date().toISOString() })
                        .eq('id', treatmentId)
                        .eq('patient_id', id)
                        .in('clinic_id', orgClinicIds);
                    if (error) throw error;

                    const actor_id = TenantContext.getUserId();
                    await this.eventsQueue.add(DFO_EVENTS.TREATMENT_DELETED, new PatientEvent(
                        clinic_id, actor_id, id, { action: 'delete_treatment', treatment_id: treatmentId }
                    ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

                    return { success: true };
                } catch (error: any) {
                    this.logger.error(`DELETE /api/patients/${id}/treatments/${treatmentId}`, error);
                    throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
                }
            }

            @Get(':id/documents')
            async getDocuments(@Param('id') id: string) {
                if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
                const clinic_id = TenantContext.getClinicId();
                if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

                const supabase = this.supabaseService.getClient();
                try {
                    const orgClinicIds = await this.getOrgClinicIds(supabase);
                    const { data, error } = await supabase.from('opdesk_sakhi_clinic_documents').select('*').eq('patient_id', id).in('clinic_id', orgClinicIds).order('created_at', { ascending: false });
                    if (error) throw error;
                    return { success: true, data: data ?? [] };
                } catch (error: any) {
                    this.logger.error(`GET /api/patients/${id}/documents`, error);
                    throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
                }
            }

            @Post(':id/documents')
            @Permissions('can_view_patients')
            async createDocument(@Param('id') id: string, @Body() body: any) {
                if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
                const clinic_id = TenantContext.getClinicId();
                if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

                const supabase = this.supabaseService.getClient();
                try {
                    const name = body?.name || body?.filename;
                    const contentType = body?.contentType || 'application/octet-stream';
                    const document_type = body?.document_type || body?.type;
                    const base64 = body?.base64;
                    const urlFromClient = body?.url;
                    if (!name || !document_type) throw new HttpException({ success: false, error: 'Document name and document_type are required' }, HttpStatus.BAD_REQUEST);

                    let fileUrl = urlFromClient || '';
                    if (base64) {
                        const fileBuffer = Buffer.from(base64, 'base64');
                        const safeName = name.replace(/\s+/g, '_');
                        const path = `${id}/${Date.now()}-${safeName}`;
                        const { error: uploadError } = await supabase.storage.from('patient-documents').upload(path, fileBuffer, { contentType, upsert: false });
                        if (uploadError) throw uploadError;
                        const { data: publicUrlData } = supabase.storage.from('patient-documents').getPublicUrl(path);
                        fileUrl = publicUrlData?.publicUrl || fileUrl;
                    }
                    if (!fileUrl) throw new HttpException({ success: false, error: 'Document url or base64 content is required' }, HttpStatus.BAD_REQUEST);

                    const { data, error } = await supabase.from('opdesk_sakhi_clinic_documents')
                        .insert({ clinic_id, patient_id: id, name, document_type, url: fileUrl, uploaded_at: new Date().toISOString() })
                        .select().single();
                    if (error) throw error;

                    const actor_id = TenantContext.getUserId();
                    await this.eventsQueue.add(DFO_EVENTS.PATIENT_DOCUMENT_UPLOADED, new PatientEvent(
                        clinic_id, actor_id, id, { action: 'upload_patient_document', document_id: data.id, document_type }
                    ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

                    return { success: true, data };
                } catch (error: any) {
                    if (error instanceof HttpException) throw error;
                    this.logger.error(`POST /api/patients/${id}/documents`, error);
                    throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
                }
            }

            @Post(':id/reset-pin')
            async resetPin(@Param('id') id: string, @Body() body: { newPin?: string }) {
                if (!this.utils.isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
                const clinic_id = TenantContext.getClinicId();
                if (!clinic_id) throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);

                const supabase = this.supabaseService.getClient();
                try {
                    // Generate a 4-digit PIN if none provided
                    const newPin = body.newPin || Math.floor(1000 + Math.random() * 9000).toString();

                    // Hash the PIN
                    const pin_hash = await bcrypt.hash(newPin, 10);

                    const orgClinicIds = await this.assertPatientInOrg(supabase, id);
                    // Update patient record
                    const { data, error } = await supabase.from('opdesk_sakhi_clinic_patients')
                        .update({
                            pin_hash,
                            failed_attempts: 0,
                            locked_until: null
                        })
                        .eq('id', id)
                        .in('clinic_id', orgClinicIds)
                        .select('id, name, mobile')
                        .single();

                    if (error) throw error;

                    const actor_id = TenantContext.getUserId();
                    await this.eventsQueue.add(DFO_EVENTS.PATIENT_PIN_RESET, new PatientEvent(
                        clinic_id, actor_id, id, { action: 'reset_patient_pin' }
                    ), { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });

                    return {
                        success: true,
                        message: 'PIN successfully reset',
                        newPin // We return it so the clinic frontend can display it to the user
                    };
                } catch (error: any) {
                    if (error instanceof HttpException) throw error;
                    this.logger.error(`POST /api/patients/${id}/reset-pin`, error);
                    throw new HttpException({ success: false, error: error?.message || 'Internal Server Error' }, HttpStatus.INTERNAL_SERVER_ERROR);
                }
            }
        }
