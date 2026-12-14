import { formatPhoneNumber } from '../../../common/validators/phone.validator';

export interface BulkImportFailure {
    row: number;
    patientId: string;
    name: string;
    phone: string;
    reason: string;
}

export function normalizePatientName(name: string): string {
    return String(name).trim().replace(/\s+/g, ' ');
}

export function phonesMatch(a: string, b: string): boolean {
    const fa = formatPhoneNumber(a);
    const fb = formatPhoneNumber(b);
    if (!fa || !fb) return false;
    if (fa === fb) return true;
    const da = fa.replace(/\D/g, '');
    const db = fb.replace(/\D/g, '');
    return da.length >= 10 && db.length >= 10 && da.slice(-10) === db.slice(-10);
}

export function expandPhoneLookupVariants(cleanMobile: string): string[] {
    const variants = new Set<string>([cleanMobile]);
    const digits = cleanMobile.replace(/\D/g, '');
    if (digits.length >= 10) {
        const last10 = digits.slice(-10);
        variants.add(last10);
        variants.add(`+91${last10}`);
        variants.add(`91${last10}`);
    }
    return Array.from(variants);
}

export function extractExternalPatientId(record: any): string | undefined {
    if (!record || typeof record !== 'object') return undefined;
    const direct = record.external_patient_id ?? record.externalPatientId;
    if (direct !== undefined && direct !== null && String(direct).trim() !== '') {
        return String(direct).trim();
    }
    const extra = record.extra_details;
    if (extra && typeof extra === 'object') {
        const fromExtra = extra.external_patient_id ?? extra.sparta?.patient_id ?? extra.source_patient_id;
        if (fromExtra !== undefined && fromExtra !== null && String(fromExtra).trim() !== '') {
            return String(fromExtra).trim();
        }
    }
    return undefined;
}

export function normalizeDoctorKey(name: string): string {
    return String(name)
        .trim()
        .toLowerCase()
        .replace(/^dr\.?\s*/i, '')
        .replace(/[^a-z0-9]/g, '');
}

export function parseIsoDateOnly(raw: unknown): { date?: string; valid: boolean } {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return { valid: true };
    }
    const str = String(raw).trim();
    const match = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
    if (!match) return { valid: false };
    const y = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    const d = parseInt(match[3], 10);
    if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) {
        return { valid: false };
    }
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
        return { valid: false };
    }
    return { date: `${match[1]}-${match[2]}-${match[3]}`, valid: true };
}

export function parsePatientAge(raw: unknown): { age?: number; valid: boolean } {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return { valid: true };
    }
    const str = String(raw).trim();
    if (!/^\d{1,3}$/.test(str)) {
        return { valid: false };
    }
    const num = parseInt(str, 10);
    if (num < 0 || num > 120) {
        return { valid: false };
    }
    return { age: num, valid: true };
}
