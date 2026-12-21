import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

export interface YellowAuditLogEntry {
    id: string;
    import_type: 'patient' | 'billing';
    clinic_id: string;
    organization_id?: string;
    original_row: Record<string, any>;
    flag_reason: string;
    resolution_action: string;
    resolved_patient_id?: string | null;
    resolved_by: string;
    resolved_at: string;
}

interface ImportLocalStoreState {
    billDatesByLedgerId: Record<string, string>;
    importHashes: Record<string, string>;
    patientUhidCounters: Record<string, number>;
    dailyInvoiceCounters: Record<string, number>;
    yellowAuditLogs: YellowAuditLogEntry[];
}

const EMPTY_STATE: ImportLocalStoreState = {
    billDatesByLedgerId: {},
    importHashes: {},
    patientUhidCounters: {},
    dailyInvoiceCounters: {},
    yellowAuditLogs: [],
};

@Injectable()
export class ImportLocalStoreService {
    private readonly logger = new Logger(ImportLocalStoreService.name);
    private readonly filePath: string;
    private state: ImportLocalStoreState | null = null;
    private writeLock: Promise<void> = Promise.resolve();

    constructor() {
        const dataDir = path.resolve(process.cwd(), 'data');
        this.filePath = path.join(dataDir, 'import-local-store.json');
    }

    private ensureLoaded(): ImportLocalStoreState {
        if (this.state) return this.state;
        try {
            if (fs.existsSync(this.filePath)) {
                const raw = fs.readFileSync(this.filePath, 'utf8');
                const parsed = JSON.parse(raw);
                this.state = {
                    billDatesByLedgerId: parsed.billDatesByLedgerId || {},
                    importHashes: parsed.importHashes || {},
                    patientUhidCounters: parsed.patientUhidCounters || {},
                    dailyInvoiceCounters: parsed.dailyInvoiceCounters || {},
                    yellowAuditLogs: Array.isArray(parsed.yellowAuditLogs) ? parsed.yellowAuditLogs : [],
                };
                return this.state;
            }
        } catch (err: any) {
            this.logger.warn(`Failed to load import-local-store.json, starting fresh: ${err?.message}`);
        }
        this.state = {
            billDatesByLedgerId: {},
            importHashes: {},
            patientUhidCounters: {},
            dailyInvoiceCounters: {},
            yellowAuditLogs: [],
        };
        return this.state;
    }

    private async persist(): Promise<void> {
        const snapshot = JSON.stringify(this.ensureLoaded(), null, 2);
        this.writeLock = this.writeLock.then(async () => {
            const dir = path.dirname(this.filePath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
            const tmpPath = `${this.filePath}.tmp`;
            await fs.promises.writeFile(tmpPath, snapshot, 'utf8');
            await fs.promises.rename(tmpPath, this.filePath);
        }).catch((err: any) => {
            this.logger.error(`Failed to persist import-local-store.json: ${err?.message}`);
        });
        await this.writeLock;
    }

    getBillDate(ledgerId: string): string | null {
        const state = this.ensureLoaded();
        return state.billDatesByLedgerId[ledgerId] || null;
    }

    async setBillDates(entries: Array<{ ledgerId: string; billDate: string }>): Promise<void> {
        if (!entries.length) return;
        const state = this.ensureLoaded();
        for (const entry of entries) {
            if (entry.ledgerId && entry.billDate) {
                state.billDatesByLedgerId[entry.ledgerId] = entry.billDate;
            }
        }
        await this.persist();
    }

    hasImportHash(hash: string): boolean {
        const state = this.ensureLoaded();
        return Boolean(state.importHashes[hash]);
    }

    async recordImportHashes(entries: Array<{ hash: string; ledgerId: string }>): Promise<void> {
        if (!entries.length) return;
        const state = this.ensureLoaded();
        for (const entry of entries) {
            if (entry.hash && entry.ledgerId) {
                state.importHashes[entry.hash] = entry.ledgerId;
            }
        }
        await this.persist();
    }

    async allocatePatientUhids(
        requests: Array<{ branchCode: string; regDate: string; existingMaxSeq?: number }>,
    ): Promise<string[]> {
        const state = this.ensureLoaded();
        const allocated: string[] = [];
        for (const req of requests) {
            const branch = (req.branchCode || 'CLINIC').toUpperCase().replace(/[^A-Z0-9]/g, '');
            const compactDate = (req.regDate || new Date().toISOString().slice(0, 10)).replace(/-/g, '').slice(0, 8);
            const key = `${branch}-${compactDate}`;
            const current = Math.max(state.patientUhidCounters[key] || 0, req.existingMaxSeq || 0);
            const next = current + 1;
            state.patientUhidCounters[key] = next;
            allocated.push(`${branch}-${compactDate}-${String(next).padStart(3, '0')}`);
        }
        if (requests.length > 0) {
            await this.persist();
        }
        return allocated;
    }

    async allocateDailyInvoices(
        requests: Array<{ clinicId: string; branchCode: string; billDate: string; existingMaxSeq?: number }>,
    ): Promise<string[]> {
        const state = this.ensureLoaded();
        const allocated: string[] = [];
        for (const req of requests) {
            const branch = (req.branchCode || 'CLINIC').toUpperCase().replace(/[^A-Z0-9]/g, '');
            const compactDate = (req.billDate || new Date().toISOString().slice(0, 10)).replace(/-/g, '').slice(0, 8);
            const key = `${req.clinicId}-${compactDate}`;
            const current = Math.max(state.dailyInvoiceCounters[key] || 0, req.existingMaxSeq || 0);
            const next = current + 1;
            state.dailyInvoiceCounters[key] = next;
            allocated.push(`INV-${branch}-${compactDate}-${String(next).padStart(4, '0')}`);
        }
        if (requests.length > 0) {
            await this.persist();
        }
        return allocated;
    }

    async appendYellowAuditLogs(entries: Omit<YellowAuditLogEntry, 'id' | 'resolved_at'>[]): Promise<void> {
        if (!entries.length) return;
        const state = this.ensureLoaded();
        const now = new Date().toISOString();
        for (const e of entries) {
            state.yellowAuditLogs.push({
                ...e,
                id: crypto.randomUUID(),
                resolved_at: now,
            });
        }
        await this.persist();
    }

    /** Test/helper inspection (backend-only) */
    getYellowAuditLogsCount(): number {
        return this.ensureLoaded().yellowAuditLogs.length;
    }
}
