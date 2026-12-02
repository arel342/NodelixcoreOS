// Skill informasi read-only: list_capabilities, get_audit_log, get_update_status.
module.exports = ({ deps, env, has, web, listSkills }) => ({
    list_capabilities: {
        description: 'Daftar kemampuan AI ini: skill yang tersedia/nonaktif, status pencarian web, akses web, terminal, dan catatan. Pakai saat pengguna bertanya "kamu bisa apa" atau saat fitur gagal.',
        parameters: { type: 'object', properties: {}, required: [] },
        target: () => 'kemampuan AI',
        policy: () => ({ mode: 'auto' }),
        handler: async () => {
            const skills = listSkills().map(s => ({ name: s.name, available: !!(s.available && s.available.ok), why_not: s.available && !s.available.ok ? s.available.reason : undefined }));
            return {
                total: skills.length,
                available: skills.filter(s => s.available).map(s => s.name),
                unavailable: skills.filter(s => !s.available).map(s => ({ name: s.name, reason: s.why_not })),
                web: {
                    fetch_enabled: web.enabled(),
                    fetch_mode: web.mode(),
                    fetch_allowed_hosts: web.hosts(),
                    search_provider: has(deps.search, 'provider') ? deps.search.provider() : null,
                    searxng_configured: has(deps.search, 'hasSearxng') ? deps.search.hasSearxng() : false
                },
                terminal_enabled: has(deps.executor, 'enabled') ? !!deps.executor.enabled() : null,
                notes_enabled: has(deps.notes, 'enabled') ? deps.notes.enabled() : false
            };
        }
    },

    get_audit_log: {
        description: 'Baca entri audit terbaru tindakan AI/skill (waktu, kanal, skill, target, hasil). Rahasia sudah disaring. Pakai untuk menjelaskan apa yang baru dijalankan atau kenapa gagal.',
        parameters: {
            type: 'object',
            properties: { limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Jumlah entri terbaru (default 10).' } },
            required: [], additionalProperties: false
        },
        normalize: args => ({ limit: args.limit === undefined ? 10 : args.limit }),
        target: () => 'audit log',
        available: () => has(deps.audit, 'tail') ? { ok: true } : { ok: false, reason: 'Audit log tidak tersedia.' },
        policy: () => ({ mode: 'auto' }),
        handler: async args => {
            const rows = await deps.audit.tail(args.limit);
            const list = Array.isArray(rows) ? rows : [];
            return {
                count: list.length,
                entries: list.slice(-args.limit).map(e => ({
                    time: e.t, channel: e.channel, skill: e.skill, target: e.target,
                    outcome: e.outcome, code: e.code || undefined, error: e.error ? String(e.error).slice(0, 200) : undefined, ms: e.ms
                }))
            };
        }
    },

    get_update_status: {
        description: 'Status pembaruan NodelixcoreOS dari GitHub: commit terpasang vs terbaru, ada update atau tidak, waktu cek terakhir, dan daftar commit baru. Hanya membaca; tidak memasang update.',
        parameters: { type: 'object', properties: {}, required: [] },
        target: () => 'status update',
        available: () => has(deps.updater, 'state') ? { ok: true } : { ok: false, reason: 'Pemeriksa update tidak tersedia.' },
        policy: () => ({ mode: 'auto' }),
        handler: async () => {
            const s = deps.updater.state();
            return {
                repo: s.repo, branch: s.branch, repo_url: s.repoUrl,
                installed_commit: s.installedCommit, latest_commit: s.latestCommit,
                update_available: !!s.updateAvailable, behind: s.behindCount, ahead: s.aheadCount,
                last_checked_at: s.lastCheckedAt, last_ok_at: s.lastCheckOkAt, last_error: s.lastCheckError || null,
                new_commits: (s.commits || []).slice(0, 5).map(c => ({ sha: String(c.short || c.hash || '').slice(0, 7), message: String(c.subject || '').slice(0, 120), date: c.date || undefined })),
                note: 'Pemasangan tetap manual: git pull origin main && npm install.'
            };
        }
    }
});
