import { createHash } from 'crypto';
import { SupabaseClient } from '@supabase/supabase-js';
import { V2UserContext } from './v2-auth.guard';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(val: any): val is string {
    return typeof val === 'string' && UUID_RE.test(val.trim());
}

export function cleanText(val: any): string | null {
    if (val === undefined || val === null) return null;
    const s = String(val).trim();
    return s.length > 0 ? s : null;
}

export function cleanNumber(val: any, fallback = 0): number {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(String(val).replace(/,/g, '').trim());
    return Number.isFinite(n) ? n : fallback;
}

export function cleanDate(val: any): string | null {
    const s = cleanText(val);
    if (!s) return null;
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    const parsed = new Date(s);
    if (!Number.isNaN(parsed.getTime())) {
        return parsed.toISOString().slice(0, 10);
    }
    return null;
}

export function computeImportHash(prefix: string, parts: Array<string | number | null | undefined>): string {
    const raw = [prefix, ...parts.map((p) => (p === undefined || p === null ? '' : String(p).trim().toLowerCase()))].join('|');
    return createHash('sha256').update(raw).digest('hex');
}

export function parsePagination(pageStr?: string, limitStr?: string, defaultLimit = 100) {
    const page = Math.max(1, Number(pageStr) || 1);
    const limit = Math.min(5000, Math.max(1, Number(limitStr) || defaultLimit));
    const from = (page - 1) * limit;
    const to = from + limit - 1;
    return { page, limit, from, to };
}

export async function resolveClinicScope(
    supabase: SupabaseClient,
    user: V2UserContext,
): Promise<{ clinicId: string | null; organizationId: string | null; clinicIds: string[] }> {
    let organizationId = user.organization_id || null;
    const clinicId = user.clinic_id || null;

    if (!organizationId && clinicId) {
        const { data } = await supabase
            .from('opdesk_clinics')
            .select('organization_id')
            .eq('id', clinicId)
            .maybeSingle();
        organizationId = data?.organization_id || null;
    }

    let clinicIds: string[] = clinicId ? [clinicId] : [];
    if (organizationId && user.is_org_admin) {
        const { data: orgClinics } = await supabase
            .from('opdesk_clinics')
            .select('id')
            .eq('organization_id', organizationId);
        if (orgClinics && orgClinics.length > 0) {
            clinicIds = orgClinics.map((c: any) => c.id);
        }
    }

    return { clinicId: clinicId || clinicIds[0] || null, organizationId, clinicIds };
}
