import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

const SANDBOX_TABLES = new Set([
    'opdesk_sakhi_clinic_patients',
    'opdesk_sakhi_clinic_appointments',
    'billing_ledger',
    'billing_payments',
    'opdesk_billing_dump',
]);

interface SandboxDbState {
    opdesk_sakhi_clinic_patients: any[];
    opdesk_sakhi_clinic_appointments: any[];
    billing_ledger: any[];
    billing_payments: any[];
    opdesk_billing_dump: any[];
}

class LocalSandboxTableQuery {
    private action: 'select' | 'insert' | 'upsert' | 'update' | 'delete' = 'select';
    private payload: any = null;
    private filters: Array<(row: any) => boolean> = [];
    private orderSpec: { col: string; ascending: boolean } | null = null;
    private rangeSpec: { from: number; to: number } | null = null;
    private limitCount: number | null = null;
    private wantSingle = false;
    private wantMaybeSingle = false;
    private wantCount = false;

    constructor(
        private readonly table: string,
        private readonly db: LocalSandboxDb,
    ) {}

    select(_cols = '*', opts?: { count?: string; head?: boolean }) {
        if (opts?.count) this.wantCount = true;
        return this;
    }

    insert(rows: any | any[]) {
        this.action = 'insert';
        this.payload = Array.isArray(rows) ? rows : [rows];
        return this;
    }

    upsert(rows: any | any[], _opts?: any) {
        this.action = 'upsert';
        this.payload = Array.isArray(rows) ? rows : [rows];
        return this;
    }

    update(patch: any) {
        this.action = 'update';
        this.payload = patch;
        return this;
    }

    delete() {
        this.action = 'delete';
        return this;
    }

    eq(col: string, val: any) {
        this.filters.push((r) => r[col] === val);
        return this;
    }

    neq(col: string, val: any) {
        this.filters.push((r) => r[col] !== val);
        return this;
    }

    in(col: string, vals: any[]) {
        const set = new Set(vals || []);
        this.filters.push((r) => set.has(r[col]));
        return this;
    }

    gte(col: string, val: any) {
        this.filters.push((r) => r[col] != null && String(r[col]) >= String(val));
        return this;
    }

    gt(col: string, val: any) {
        this.filters.push((r) => r[col] != null && String(r[col]) > String(val));
        return this;
    }

    lt(col: string, val: any) {
        this.filters.push((r) => r[col] != null && String(r[col]) < String(val));
        return this;
    }

    lte(col: string, val: any) {
        this.filters.push((r) => r[col] != null && String(r[col]) <= String(val));
        return this;
    }

    is(col: string, val: any) {
        this.filters.push((r) => (val === null ? r[col] == null : r[col] === val));
        return this;
    }

    not(col: string, op: string, val: any) {
        if (op === 'is' && val === null) {
            this.filters.push((r) => r[col] != null);
        }
        return this;
    }

    ilike(col: string, pattern: string) {
        const needle = String(pattern || '').replace(/%/g, '').toLowerCase();
        this.filters.push((r) => String(r[col] ?? '').toLowerCase().includes(needle));
        return this;
    }

    or(expr: string) {
        const clauses = expr.split(',').map((s) => s.trim()).filter(Boolean);
        this.filters.push((r) =>
            clauses.some((c) => {
                const m = c.match(/^([a-zA-Z0-9_]+)\.ilike\.%(.*)%$/);
                if (!m) return false;
                return String(r[m[1]] ?? '').toLowerCase().includes(m[2].toLowerCase());
            }),
        );
        return this;
    }

    order(col: string, opts?: { ascending?: boolean }) {
        this.orderSpec = { col, ascending: opts?.ascending !== false };
        return this;
    }

    range(from: number, to: number) {
        this.rangeSpec = { from, to };
        return this;
    }

    limit(n: number) {
        this.limitCount = n;
        return this;
    }

    single() {
        this.wantSingle = true;
        return this;
    }

    maybeSingle() {
        this.wantMaybeSingle = true;
        return this;
    }

    then<TResult1 = any, TResult2 = never>(
        onfulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return this.execute().then(onfulfilled, onrejected);
    }

    private async execute(): Promise<{ data: any; error: any; count?: number }> {
        const rows = this.db.getTable(this.table);
        const matches = (r: any) => this.filters.every((fn) => fn(r));

        if (this.action === 'insert' || this.action === 'upsert') {
            const now = new Date().toISOString();
            const inserted: any[] = [];
            for (const item of this.payload) {
                const row = {
                    id: item.id || crypto.randomUUID(),
                    created_at: item.created_at || now,
                    updated_at: item.updated_at || now,
                    ...item,
                };
                const existingIdx = this.action === 'upsert' && item.id ? rows.findIndex((r) => r.id === item.id) : -1;
                if (existingIdx >= 0) {
                    rows[existingIdx] = { ...rows[existingIdx], ...row };
                    inserted.push(rows[existingIdx]);
                } else {
                    rows.push(row);
                    inserted.push(row);
                }
            }
            await this.db.persist();
            const out = this.wantSingle || this.wantMaybeSingle ? inserted[0] || null : inserted;
            return { data: out, error: null };
        }

        if (this.action === 'update') {
            const updated: any[] = [];
            for (let i = 0; i < rows.length; i++) {
                if (matches(rows[i])) {
                    rows[i] = { ...rows[i], ...this.payload, updated_at: new Date().toISOString() };
                    updated.push(rows[i]);
                }
            }
            await this.db.persist();
            const out = this.wantSingle || this.wantMaybeSingle ? updated[0] || null : updated;
            return { data: out, error: null };
        }

        if (this.action === 'delete') {
            const kept: any[] = [];
            const removed: any[] = [];
            for (const r of rows) {
                if (matches(r)) removed.push(r);
                else kept.push(r);
            }
            this.db.setTable(this.table, kept);
            await this.db.persist();
            return { data: removed, error: null };
        }

        let result = rows.filter(matches);
        const totalCount = result.length;
        if (this.orderSpec) {
            const { col, ascending } = this.orderSpec;
            result = [...result].sort((a, b) => {
                const va = String(a[col] ?? '');
                const vb = String(b[col] ?? '');
                return ascending ? va.localeCompare(vb) : vb.localeCompare(va);
            });
        }
        if (this.rangeSpec) {
            result = result.slice(this.rangeSpec.from, this.rangeSpec.to + 1);
        } else if (this.limitCount !== null) {
            result = result.slice(0, this.limitCount);
        }

        if (this.wantSingle || this.wantMaybeSingle) {
            return { data: result[0] || null, error: null, ...(this.wantCount ? { count: totalCount } : {}) };
        }
        return { data: result, error: null, ...(this.wantCount ? { count: totalCount } : {}) };
    }
}

export class LocalSandboxDb {
    private readonly filePath: string;
    private state: SandboxDbState | null = null;
    private writeLock: Promise<void> = Promise.resolve();

    constructor() {
        this.filePath = path.join(path.resolve(process.cwd(), 'data'), 'local-sandbox-db.json');
    }

    private ensureLoaded(): SandboxDbState {
        if (this.state) return this.state;
        try {
            if (fs.existsSync(this.filePath)) {
                const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
                this.state = {
                    opdesk_sakhi_clinic_patients: parsed.opdesk_sakhi_clinic_patients || [],
                    opdesk_sakhi_clinic_appointments: parsed.opdesk_sakhi_clinic_appointments || [],
                    billing_ledger: parsed.billing_ledger || [],
                    billing_payments: parsed.billing_payments || [],
                    opdesk_billing_dump: parsed.opdesk_billing_dump || [],
                };
                return this.state;
            }
        } catch {
            // ignore and start fresh
        }
        this.state = {
            opdesk_sakhi_clinic_patients: [],
            opdesk_sakhi_clinic_appointments: [],
            billing_ledger: [],
            billing_payments: [],
            opdesk_billing_dump: [],
        };
        return this.state;
    }

    getTable(table: string): any[] {
        const s = this.ensureLoaded() as any;
        if (!s[table]) s[table] = [];
        return s[table];
    }

    setTable(table: string, rows: any[]) {
        const s = this.ensureLoaded() as any;
        s[table] = rows;
    }

    async persist(): Promise<void> {
        const snapshot = JSON.stringify(this.ensureLoaded());
        this.writeLock = this.writeLock.then(async () => {
            const dir = path.dirname(this.filePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const tmp = `${this.filePath}.tmp`;
            await fs.promises.writeFile(tmp, snapshot, 'utf8');
            await fs.promises.rename(tmp, this.filePath);
        });
        await this.writeLock;
    }

    wrapClient(realClient: any): any {
        return new Proxy(realClient, {
            get: (target, prop, receiver) => {
                if (prop === 'from') {
                    return (table: string) => {
                        if (SANDBOX_TABLES.has(table)) {
                            return new LocalSandboxTableQuery(table, this);
                        }
                        return target.from(table);
                    };
                }
                const val = Reflect.get(target, prop, receiver);
                return typeof val === 'function' ? val.bind(target) : val;
            },
        });
    }
}
