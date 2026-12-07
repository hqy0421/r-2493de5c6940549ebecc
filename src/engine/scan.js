// 坏触点以项目身份记录。规范字段为 profile.faults（项目 id 数组）；
// 同时兼容早期/外部数据里常见的别名写法，统一在读取时归一化。
const FAULT_FIELDS = ['faults', 'faultIds', 'broken', 'brokenContacts', 'damaged', 'blocked'];

export function faultIdsOf(profile) {
  if (!profile || typeof profile !== 'object') return [];
  for (const field of FAULT_FIELDS) {
    const raw = profile[field];
    if (!Array.isArray(raw)) continue;
    const ids = [];
    for (const entry of raw) {
      if (typeof entry === 'string') {
        ids.push(entry);
      } else if (entry && typeof entry === 'object') {
        const nested = entry.item;
        const id = entry.id ?? entry.itemId ?? entry.contactId
          ?? (typeof nested === 'string' ? nested : nested?.id);
        if (typeof id === 'string') ids.push(id);
      }
    }
    return ids;
  }
  return [];
}

// 未做坏触点剔除的完整路径：保留真实板面的全部项目与原始组序，
// 供板面绘制、讲义、位置说明等需要“名义路径”的地方使用。
export function buildFullPlan(profile) {
  const buckets = new Map();
  const byPosition = [...profile.items].sort((a, b) => a.row - b.row || a.col - b.col);
  for (const item of byPosition) {
    const key = profile.mode === 'rows' ? String(item.row) : item.group;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  return Array.from(buckets, ([key, items]) => ({
    id: profile.mode + ':' + key,
    label: profile.mode === 'rows' ? '第 ' + key + ' 行' : key,
    items,
  }));
}

// 实际扫描路径：坏触点所在格不停留；某组（行模式下即某一行）的项目
// 全部被标记时，整组从根层轮转中移除；其余组保持原有次序。
export function buildPlan(profile) {
  const faults = new Set(faultIdsOf(profile));
  return buildFullPlan(profile)
    .map(branch => ({...branch, items: branch.items.filter(item => !faults.has(item.id))}))
    .filter(branch => branch.items.length > 0);
}

// 坏触点与待练目标的完整评估，供开练前拦截、工作台标记面板和试按共用。
export function assessFaults(profile) {
  const items = Array.isArray(profile?.items) ? profile.items : [];
  const byId = new Map(items.map(item => [item.id, item]));
  const requested = faultIdsOf(profile);
  const faultIds = [...new Set(requested)].filter(id => byId.has(id));
  const faultSet = new Set(faultIds);

  const fullPlan = buildFullPlan(profile);
  const nominal = new Map();
  for (const branch of fullPlan) {
    branch.items.forEach((item, index) => {
      nominal.set(item.id, {branch, position: index + 1, total: branch.items.length});
    });
  }

  const faults = faultIds.map(id => {
    const item = byId.get(id);
    const ref = nominal.get(id);
    return {
      id,
      label: item.label,
      row: item.row,
      col: item.col,
      group: item.group,
      branchId: ref?.branch.id ?? null,
      branchLabel: ref?.branch.label ?? null,
      position: ref?.position ?? 1,
      total: ref?.total ?? 1,
    };
  });

  const plan = buildPlan(profile);
  const sealedBranches = fullPlan
    .filter(branch => branch.items.length > 0 && branch.items.every(item => faultSet.has(item.id)))
    .map(branch => ({id: branch.id, label: branch.label, itemIds: branch.items.map(item => item.id)}));

  const blockedTargets = (Array.isArray(profile?.targets) ? profile.targets : [])
    .map((id, index) => {
      const item = byId.get(id) ?? null;
      const ref = nominal.get(id);
      return {
        index,
        id,
        label: item?.label ?? id,
        row: item?.row ?? null,
        col: item?.col ?? null,
        branchLabel: ref?.branch.label ?? null,
        position: ref?.position ?? null,
        total: ref?.total ?? null,
        faulted: faultSet.has(id),
      };
    })
    .filter(row => row.faulted);

  const reachableCount = items.filter(item => !faultSet.has(item.id)).length;
  return {
    faultIds,
    faultSet,
    faults,
    fullPlan,
    plan,
    sealedBranches,
    blockedTargets,
    reachableCount,
    totalItems: items.length,
    // 没有任何可达格、或存在落在坏格上的待练目标时，不应开启新一轮。
    ready: plan.length > 0 && blockedTargets.length === 0,
  };
}

// 开练拦截的统一中文说明，练习页与工作台试按共用同一措辞。
export function faultBlockMessage(report) {
  const names = report.blockedTargets.map(row => {
    const where = row.row != null ? `第 ${row.row} 行第 ${row.col} 列` : '原位置';
    const branch = row.branchLabel ? `（${row.branchLabel}内第 ${row.position} / ${row.total} 格）` : '';
    return `第 ${row.index + 1} 个目标「${row.label}」${where}${branch}`;
  }).join('；');
  return `待练目标恰在坏触点上：${names}。实际扫描不会停在这些格，本轮注定选不到；`
    + '原目标已保留，请在排练台恢复对应触点后再开始。';
}

export class ScanClock {
  constructor(plan, dwell, time) {
    this.plan = plan;
    this.dwell = dwell;
    this.branch = null;
    this.index = 0;
    this.deadline = time + dwell;
    this.remaining = null;
  }

  current() {
    const branch = this.plan[this.branch ?? this.index];
    return this.branch === null
      ? {kind: 'branch', id: branch.id, ids: branch.items.map(item => item.id)}
      : {kind: 'item', id: branch.items[this.index].id, ids: [branch.items[this.index].id]};
  }

  cursor(time) {
    return {
      branch: this.branch === null ? null : this.plan[this.branch].id,
      ...this.current(),
      remaining: this.remaining ?? Math.max(0, this.deadline - time),
    };
  }

  advance(time) {
    if (this.remaining !== null || time < this.deadline) return null;
    const from = this.current().id;
    const first = this.deadline;
    const steps = Math.floor((time - first) / this.dwell) + 1;
    const size = this.branch === null ? this.plan.length : this.plan[this.branch].items.length;
    this.index = (this.index + steps) % size;
    this.deadline += steps * this.dwell;
    return {from, to: this.current().id, first, steps};
  }

  freeze(time) {
    this.remaining ??= Math.max(0, this.deadline - time);
  }

  resume(time) {
    if (this.remaining === null) return;
    this.deadline = time + this.remaining;
    this.remaining = null;
  }

  activate(time) {
    const previous = this.current();
    if (this.branch === null) {
      this.branch = this.index;
      this.index = 0;
      this.rearm(time);
      return {kind: 'enter', id: previous.id};
    }
    this.index = this.branch;
    this.branch = null;
    this.rearm(time);
    return {kind: 'select', id: previous.id};
  }

  leave(time) {
    if (this.branch === null) return null;
    const id = this.plan[this.branch].id;
    this.index = this.branch;
    this.branch = null;
    this.rearm(time);
    return {kind: 'back', id};
  }

  rearm(time) {
    this.remaining = null;
    this.deadline = time + this.dwell;
  }
}
