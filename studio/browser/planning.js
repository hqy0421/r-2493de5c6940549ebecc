import {assessFaults, faultBlockMessage} from "../../src/scan.js";
import {accessCSV} from "../handout/export.js";
import {physicalCaption} from "../plan/grid.js";
import {millis, PlanningSession} from "../workshop/planning.js";
import {boardBox, control, download, node, properties, tableBox} from "./dom.js";

import {RehearsalView} from "./rehearsal.js";

const modeLabel = mode => mode === "rows" ? "按行列" : "按组";

function summaryCard(label, value) {
  const card = node("article");
  card.append(node("span", label), node("strong", value));
  return card;
}

function warnings(layout) {
  const list = node("ul");
  if (layout.rowGaps.length) {
    list.append(node("li", "整行留空：" + layout.rowGaps.join("、")));
  }
  if (layout.columnGaps.length) {
    list.append(node("li", "整列留空：" + layout.columnGaps.join("、")));
  }
  for (const duplicates of layout.duplicateLabels) {
    const at = duplicates.map(item => item.id + "（" + physicalCaption(item) + "）");
    list.append(node("li", "同名项目“" + duplicates[0].label + "”：" + at.join("、")));
  }
  if (!list.children.length) {
    return node("p", "未发现整行、整列留空或同名项目。", "empty");
  }
  return list;
}

function methodRow(method, title) {
  return [title, method.plan.length, millis(method.weighted), millis(method.worst), millis(method.total)];
}

function accessSamples(pair) {
  const headers = ["扫描方式", "根层分支", "加权平均", "最长轮候", "目标全程"];
  return tableBox(headers, [
    methodRow(pair.current, "当前 · " + modeLabel(pair.currentMode)),
    methodRow(pair.alternate, "另一方式 · " + modeLabel(pair.otherMode)),
  ], "扫描方式对照");
}

function deltaText(delta) {
  if (delta === 0) return "相同";
  return delta > 0 ? "多 " + millis(delta) : "少 " + millis(-delta);
}

function changesTable(pair) {
  return tableBox(["项目", "当前分支", "另一分支", "从首分支起的差距"],
    pair.changes.map(row => [row.item.label, row.from, row.to, deltaText(row.delta)]),
    "逐项目轮候差异");
}

function sequenceTable(current) {
  const rows = current.sequence.map(row => [
    row.index,
    row.item?.label ?? row.id,
    row.branch?.label ?? "—",
    row.dwellCount ?? "—",
    millis(row.time),
    millis(row.cumulative),
    row.blocked ? "坏触点 · 扫描跳过" : "可达",
  ]);
  return tableBox(["序号", "目标", "所在分支", "经过格数", "当前耗时", "累计耗时", "扫描状态"], rows,
    "预估到达时间", "这个板面未设置目标序列");
}

function faultPanelContent(session, actions, notify) {
  const report = session.faultAssessment();
  const wrap = node("div");
  if (!report.faultIds.length) {
    wrap.append(node("p",
      "还没有标记坏触点。在左侧板面点击格角的“坏”，或选中格子后用“标记为坏触点”；标记后实际扫描不再停在这些格。",
      "empty"));
    return wrap;
  }

  const alerts = node("div", "fault-alerts");
  if (report.blockedTargets.length) {
    const alert = node("p", faultBlockMessage(report), "fault-block");
    alert.setAttribute("role", "alert");
    alerts.append(alert);
  }
  if (report.sealedBranches.length) {
    const sealed = node("ul", "fault-sealed");
    for (const branch of report.sealedBranches) {
      sealed.append(node("li", "整组全封，跳过该组：" + branch.label
        + "（" + branch.itemIds.map(id => session.record.profile.items.find(item => item.id === id)?.label ?? id).join("、") + "）；其他组保持原次序。"));
    }
    alerts.append(sealed);
  }
  wrap.append(alerts);

  const rows = report.faults.map(fault => [
    fault.label,
    fault.id,
    physicalCaption(fault),
    (fault.branchLabel ?? "—") + "，第 " + fault.position + " / " + fault.total + " 格",
    (() => {
      const restore = control("恢复触点", () => actions.toggleFault?.(fault.id));
      restore.dataset.restoreFault = fault.id;
      restore.setAttribute("aria-label", "恢复 " + fault.label + " 触点");
      return restore;
    })(),
  ]);
  wrap.append(tableBox(["坏触点", "项目标识", "实体位置", "原分组位置", "操作"], rows,
    "本次板面标记的坏触点", "没有坏触点"));
  wrap.append(node("p",
    "标记随板面保存在本机方案架；点“装入练习器”后，练习页的实际扫描与开练检查都会使用这份标记。恢复触点后，原目标无需改动即可重新演练。",
    "fault-hint"));
  return wrap;
}

export class PlanningView {
  constructor(parent, notify, actions) {
    Object.assign(this, {parent, notify});
    // 第三个参数既支持旧的 saveWeights 回调，也支持
    // {saveWeights, saveFaults, activate} 动作集合。
    if (typeof actions === "function") {
      this.save = actions;
      this.saveFaults = null;
      this.activateAction = null;
    } else {
      this.save = actions?.saveWeights ?? null;
      this.saveFaults = actions?.saveFaults ?? null;
      this.activateAction = actions?.activate ?? null;
    }
    const find = id => parent.querySelector("#" + id);
    this.header = find("planning-record");
    this.board = find("blueprint");
    this.detail = find("cell-detail");
    this.warningZone = find("warnings");
    this.faultZone = find("fault-panel");
    this.activateButton = find("fault-activate");
    this.holdForm = find("hold-form");
    this.weights = find("weights");
    this.summary = find("budget-summary");
    this.rows = find("budget-rows");
    this.scenario = find("scenario");
    this.path = find("target-path");
    this.rehearsal = new RehearsalView(parent, notify);
    this.holdForm.addEventListener("submit", event => this.onHold(event));
    this.weights.addEventListener("submit", event => this.onWeights(event));
    find("estimate").addEventListener("click", () => this.updateWeights(false));
    find("access-export").addEventListener("click", () => this.export());
    this.activateButton?.addEventListener("click", () => this.activateBoard());
  }

  load(record, generation) {
    if (!record) {
      this.session = null;
      this.faultZone?.replaceChildren();
      return;
    }
    if (!this.session || this.session.record !== record) {
      this.session = new PlanningSession(record);
      const {minHold, longHold} = record.profile;
      const hold = this.holdForm.elements.hold;
      hold.min = minHold;
      hold.max = longHold - 1;
      hold.value = this.session.hold;
    }
    this.generation = generation;
    this.header.textContent = record.profile.name;
    this.drawBoard();
    this.renderFaultPanel();
    this.renderEstimates();
  }

  activateBoard() {
    try {
      if (!this.activateAction) return;
      const profile = this.activateAction();
      this.notify("已将“" + profile.name + "”（含坏触点标记）装入练习器，返回练习页后可开始新一轮");
    } catch (error) {
      this.notify(error.message, true);
    }
  }

  renderFaultPanel() {
    if (!this.faultZone || !this.session) return;
    this.faultZone.replaceChildren(faultPanelContent(this.session, this, this.notify));
  }

  async toggleFault(id) {
    if (!this.session?.hasItem(id)) return;
    const key = this.session.record.key;
    const next = this.session.toggleFaultIds(id);
    const label = this.session.record.profile.items.find(item => item.id === id)?.label ?? id;
    const marked = next.includes(id);
    const focusedId = this.session.focus;
    try {
      if (!this.saveFaults) throw new Error("当前工作台不支持保存坏触点标记");
      const result = await this.saveFaults(key, this.generation, next);
      if (this.session?.record.key !== key) return;
      const hold = this.session.hold;
      this.session = new PlanningSession(result.record);
      this.generation = result.generation;
      this.session.setHold(hold);
      this.session.setFocus(focusedId);
      this.drawBoard();
      this.renderFaultPanel();
      this.renderEstimates();
      // 重绘会销毁被点击的格角按钮；把键盘焦点交还给同一格的新开关，
      // 方便键盘用户连续标记/恢复。
      this.board.querySelector('[data-fault-toggle="' + id + '"]')?.focus();
      this.notify(marked
        ? "已把「" + label + "」标记为坏触点，实际扫描将跳过该格"
        : "已恢复「" + label + "」触点，原目标可重新演练");
    } catch (error) {
      this.notify(error.message, true);
      this.drawBoard();
      this.renderFaultPanel();
    }
  }

  drawBoard() {
    const {layout, focus} = this.session;
    const report = this.session.faultAssessment();
    this.board.replaceChildren(boardBox(layout.grid, focus, id => this.selectCell(id), {
      faultIds: report.faultIds,
      onToggleFault: id => this.toggleFault(id),
    }));
    const spot = this.session.focusedCell();
    const list = spot.neighbors.map(row => [
      row.direction, row.item.label, row.distance, physicalCaption(row.item),
    ]);
    const faulted = report.faultSet.has(spot.item.id);
    const markButton = control(faulted ? "恢复此触点" : "标记为坏触点", () => this.toggleFault(spot.item.id));
    markButton.id = "mark-fault";
    markButton.setAttribute("aria-pressed", String(faulted));
    markButton.classList.toggle("fault-restore", faulted);
    const actions = node("div", undefined, "buttons fault-actions");
    actions.append(markButton);
    this.detail.replaceChildren(
      node("h3", spot.item.label + (faulted ? "（坏触点）" : "")),
      properties([
        ["标识", spot.item.id],
        ["实体位置", physicalCaption(spot.item)],
        ["扫描路径", spot.group.label + "，第 " + spot.group.index + " / " + spot.group.total + " 格"],
        ["触点状态", faulted ? "坏触点 · 实际扫描跳过此格" : "正常"],
      ]),
      tableBox(["位置", "相邻项目", "距离", "坐标"], list, "最近相邻项目", "四个方向无同排或同列项目"),
      actions,
    );
    this.warningZone.replaceChildren(warnings(layout));
  }

  selectCell(id) {
    this.session.setFocus(id);
    this.drawBoard();
    const selected = [...this.board.querySelectorAll("button")].find(button => button.dataset.cell === id);
    selected?.focus();
  }

  renderEstimates() {
    const pair = this.session.results();
    this.rehearsal.connect(this.session);
    const {current} = pair;
    const targetValue = !current.sequence.length
      ? "无目标"
      : current.blocked.length
        ? current.blocked.length + " / " + current.sequence.length + " 个目标在坏格"
        : millis(current.total);
    this.summary.replaceChildren(
      summaryCard("根层分支数（实际扫描）", current.plan.length),
      summaryCard("当前目标全程", targetValue),
      summaryCard("本板最长轮候", millis(current.worst)),
      summaryCard("加权平均轮候", current.weighted === null ? "未填写频度" : millis(current.weighted)),
    );
    this.rows.replaceChildren(this.weightTable(current));
    this.scenario.replaceChildren(accessSamples(pair), changesTable(pair));
    this.path.replaceChildren(sequenceTable(current));
  }

  weightTable(current) {
    const values = current.access.map(row => {
      const input = node("input");
      input.type = "number";
      input.min = "0";
      input.max = "50";
      input.step = "1";
      input.required = true;
      input.value = row.weight;
      input.dataset.row = row.item.id;
      input.setAttribute("aria-label", row.item.label + " 的预计频度");
      return [
        row.item.label, row.branch.label, millis(row.first), millis(row.average), millis(row.worst), input,
      ];
    });
    return tableBox(["项目", "实际分支", "从首分支开始", "平均轮候", "最长轮候", "计划频度"],
      values, "逐格轮候估算");
  }

  collectWeights() {
    for (const input of this.rows.querySelectorAll("input")) {
      this.session.setWeight(input.dataset.row, input.valueAsNumber);
    }
  }

  onHold(event) {
    event.preventDefault();
    try {
      this.collectWeights();
      this.session.setHold(this.holdForm.elements.hold.valueAsNumber);
      this.renderEstimates();
      this.notify("已按这次所填短按时长刷新估算");
    } catch (error) {
      this.notify(error.message, true);
    }
  }

  onWeights(event) {
    event.preventDefault();
    this.updateWeights(true);
  }

  async updateWeights(persist) {
    try {
      this.collectWeights();
      const hold = this.session.hold;
      if (persist) {
        const key = this.session.record.key;
        const result = await this.save(key, this.generation, this.session.weightRows());
        if (this.session?.record.key !== key) return;
        this.session = new PlanningSession(result.record);
        this.generation = result.generation;
        this.session.setHold(hold);
      }
      this.renderEstimates();
      this.notify(persist ? "已保存板面项目的计划频度" : "已更新估算");
    } catch (error) {
      this.notify(error.message, true);
    }
  }

  export() {
    try {
      this.collectWeights();
      const result = this.session.results();
      const text = accessCSV(this.session.record, result.current);
      download(text, "text/csv;charset=utf-8", this.session.record.key + "-access.csv");
    } catch (error) {
      this.notify(error.message, true);
    }
  }
}

