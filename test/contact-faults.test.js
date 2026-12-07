import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import {validateProfile, STORAGE_KEY} from "../src/profile.js";
import {assessFaults, buildFullPlan, buildPlan, faultBlockMessage, ScanClock} from "../src/scan.js";
import {Practice} from "../src/practice.js";
import {modelPlan, matchingScenario} from "../studio/plan/budget.js";
import {rehearseGoals} from "../studio/plan/rehearsal.js";
import {emptyShelf, LIBRARY_KEY, StaleShelf} from "../studio/shelf/library.js";
import {beginRecord} from "../studio/shelf/record.js";
import {importTransfer, readTransfer, transferFile} from "../studio/shelf/transfer.js";
import {StudioState} from "../studio/workshop/state.js";

const demo = JSON.parse(readFileSync(new URL("../samples/desk.json", import.meta.url), "utf8"));
const time = new Date("2025-01-01T00:00:00Z");

function fakeStorage() {
  const map = new Map();
  return {
    getItem(key) { return map.get(key) ?? null; },
    setItem(key, data) { map.set(key, data); },
  };
}

const branchIds = plan => plan.map(branch => branch.id);
const leafIds = plan => plan.flatMap(branch => branch.items.map(item => item.id));

test("fault marking removes dead cells but keeps every other cell and group order", () => {
  const rows = {...demo, faults: ["strip", "blind"]};
  const plan = buildPlan(rows);
  assert.deepEqual(branchIds(plan), ["rows:1", "rows:2", "rows:3"]);
  assert.deepEqual(leafIds(plan), ["lamp", "bell", "flag", "fan", "timer"]);
  // 被标记的格仍在名义路径里，供板面绘制与位置说明使用。
  assert.deepEqual(leafIds(buildFullPlan(rows)),
    ["lamp", "strip", "bell", "flag", "fan", "blind", "timer"]);
});

test("a fully sealed group is skipped while other groups keep original order (both modes)", () => {
  const sealedRow = {...demo, mode: "rows", faults: ["bell", "flag"]};
  assert.deepEqual(branchIds(buildPlan(sealedRow)), ["rows:1", "rows:3"]);
  assert.deepEqual(buildPlan(sealedRow).map(b => b.label), ["第 1 行", "第 3 行"]);

  const sealedGroup = {...demo, mode: "groups", faults: ["bell", "flag", "timer"]};
  const plan = buildPlan(sealedGroup);
  assert.deepEqual(branchIds(plan), ["groups:照明", "groups:环境"]);
  assert.deepEqual(plan.map(b => b.label), ["照明", "环境"]);
  assert.deepEqual(plan.find(b => b.id === "groups:环境").items.map(i => i.id), ["fan", "blind"]);

  // 只封掉组内一格时组仍在，只是该格不停留。
  const oneDead = {...demo, mode: "groups", faults: ["flag"]};
  const hint = buildPlan(oneDead).find(b => b.id === "groups:提示");
  assert.deepEqual(hint.items.map(i => i.id), ["bell", "timer"]);
});

test("ScanClock over the fault-filtered plan never lands on a dead or sealed slot", () => {
  // 行 3 名义顺序 fan → blind → timer；blind 坏了，压缩为 fan → timer。
  const plan = buildPlan({...demo, faults: ["blind"]});
  const clock = new ScanClock(plan, 900, 0);
  assert.equal(clock.advance(900).to, "rows:2");
  assert.equal(clock.advance(1800).to, "rows:3");
  clock.activate(1800);
  const seen = [clock.current().id];
  for (const t of [2700, 3600, 4500, 5400]) {
    clock.advance(t);
    seen.push(clock.current().id);
  }
  assert.deepEqual(seen, ["fan", "timer", "fan", "timer", "fan"]);
});

test("a sealed row disappears from the live Practice root rotation", () => {
  const run = new Practice({...demo, faults: ["bell", "flag"]}, 0);
  const rootIds = [run.scan.cursor(0).id];
  for (const t of [900, 1800, 2700, 3600, 4500, 5400]) {
    run.tick(t);
    rootIds.push(run.scan.cursor(t).id);
  }
  assert.ok(!rootIds.includes("rows:2"), "封闭的第 2 行不应出现在根层轮转：" + rootIds.join(","));
  assert.deepEqual(rootIds.slice(0, 4), ["rows:1", "rows:3", "rows:1", "rows:3"]);
});

test("validator canonicalizes fault ids and accepts the common aliases", () => {
  assert.deepEqual(validateProfile({...demo, faults: ["lamp", "lamp", "fan"]}).faults, ["lamp", "fan"]);
  assert.deepEqual(validateProfile({...demo, broken: ["strip"]}).faults, ["strip"]);
  assert.deepEqual(validateProfile({...demo, brokenContacts: [{id: "timer"}]}).faults, ["timer"]);
  assert.throws(() => validateProfile({...demo, faults: ["ghost"]}), /坏触点/);
  assert.throws(() => validateProfile({...demo, faults: ["lamp", "nope"]}), /坏触点/);
  // 旧方案没有 faults 字段时默认为空，行为与基线一致。
  assert.deepEqual(validateProfile(demo).faults, []);
});

test("assessFaults names the blocked target, sealed groups and keeps the original targets", () => {
  const profile = {...demo, targets: ["strip", "flag", "timer"], faults: ["strip", "bell", "flag"]};
  const report = assessFaults(profile);
  assert.equal(report.ready, false);
  assert.deepEqual(report.blockedTargets.map(t => t.id), ["strip", "flag"]);
  assert.deepEqual(report.sealedBranches.map(b => b.id), ["rows:2"]);
  assert.equal(report.reachableCount, 4);
  assert.match(faultBlockMessage(report), /目标「灯带」第 1 行第 3 列/);
  assert.match(faultBlockMessage(report), /目标「标记旗」/);
  // 原目标序列没有被评估过程改写。
  assert.deepEqual(profile.targets, ["strip", "flag", "timer"]);
});

test("faults that miss no target keep the native rehearsal agreeing with the estimate", () => {
  const profile = {...demo, targets: ["strip", "timer"], faults: ["bell"]};
  const estimate = modelPlan(profile, [], 200);
  const actual = rehearseGoals(profile, 200);
  assert.equal(actual.complete, true);
  assert.equal(actual.failure, "");
  assert.deepEqual(actual.rows.map(row => row.actual), ["strip", "timer"]);
  assert.equal(actual.elapsed, estimate.total);
  assert.deepEqual(actual.trace.summary.choices.map(c => c.id), ["strip", "timer"]);
});

test("a target on a broken cell blocks rehearsal with a clear report; restoring the contact replays the original target", () => {
  const broken = {...demo, targets: ["strip", "flag"], faults: ["strip"]};
  const estimate = modelPlan(broken, [], 200);
  assert.equal(estimate.sequence[0].blocked, true);
  assert.equal(estimate.sequence[0].time, null);
  assert.equal(estimate.sequence[1].blocked, false);

  const blocked = rehearseGoals(broken, 200);
  assert.equal(blocked.complete, false);
  assert.equal(blocked.rows.length, 0);
  assert.equal(blocked.trace, null);
  assert.deepEqual(blocked.blocked.map(row => row.id), ["strip"]);
  assert.match(blocked.failure, /灯带/);
  assert.match(blocked.failure, /恢复/);

  // 恢复触点（移除坏标记）后，原目标序列可以完整重新演练。
  const restored = rehearseGoals({...broken, faults: []}, 200);
  assert.equal(restored.complete, true);
  assert.deepEqual(restored.rows.map(row => row.goal), ["strip", "flag"]);
  assert.deepEqual(restored.rows.map(row => row.actual), ["strip", "flag"]);
});

test("both scan modes and the scenario comparison stay consistent with fault marks", () => {
  const profile = {...demo, mode: "rows", targets: ["timer"], faults: ["blind"]};
  const pair = matchingScenario(profile, [], 200);
  assert.equal(pair.current.plan.some(b => b.items.some(i => i.id === "blind")), false);
  assert.equal(pair.alternate.plan.some(b => b.items.some(i => i.id === "blind")), false);
  for (const model of [pair.current, pair.alternate]) {
    assert.ok(model.sequence[0].blocked === false);
    assert.equal(model.worst > 0, true);
  }
  // 全部触点损坏时估算不再抛错，最坏轮候为空值。
  const allDead = {...demo, faults: demo.items.map(i => i.id), targets: []};
  const empty = modelPlan(allDead, [], 200);
  assert.deepEqual(empty.plan, []);
  assert.equal(empty.worst, null);
  assert.equal(empty.total, 0);
  const blockedAll = rehearseGoals({...allDead, targets: ["lamp"]}, 200);
  assert.equal(blockedAll.complete, false);
  assert.deepEqual(blockedAll.blocked.map(b => b.id), ["lamp"]);
});

test("StudioState persists fault marks per board, guards stale saves, and activates them into the trainer", async () => {
  const storage = fakeStorage();
  const state = new StudioState(storage, demo, () => time);
  const record = await state.capture({name: "现场坏板", useExample: true});
  assert.equal(state.shelf.generation, 1);

  const updated = await state.saveFaults(record.key, state.shelf.generation, ["strip", "bell", "strip"]);
  assert.deepEqual(updated.profile.faults, ["strip", "bell"]);
  assert.equal(state.shelf.generation, 2);
  const storedShelf = JSON.parse(storage.getItem(LIBRARY_KEY));
  assert.deepEqual(storedShelf.profiles[0].profile.faults, ["strip", "bell"]);

  await assert.rejects(
    state.saveFaults(record.key, 1, ["lamp"]),
    StaleShelf,
  );

  // 指向不存在项目的标记被校验拒绝，且不会写入。
  await assert.rejects(
    state.saveFaults(record.key, state.shelf.generation, ["ghost"]),
    /坏触点/,
  );

  const activated = state.activate();
  assert.deepEqual(activated.faults, ["strip", "bell"]);
  const trainerStored = JSON.parse(storage.getItem(STORAGE_KEY));
  assert.deepEqual(trainerStored.faults, ["strip", "bell"]);
  assert.deepEqual(validateProfile(trainerStored).faults, ["strip", "bell"]);

  // 恢复触点：清空标记后装入练习器，原目标仍在。
  const restored = await state.saveFaults(record.key, state.shelf.generation, []);
  assert.deepEqual(restored.profile.faults, []);
  assert.deepEqual(restored.profile.targets, demo.targets);
  state.activate();
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)).faults, []);
});

test("fault marks travel inside exported board records and single-board JSON", () => {
  const record = beginRecord("p-faults", {...demo, faults: ["strip", "flag"]}, time);
  const bundle = transferFile([record]);
  const rows = readTransfer(bundle);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].profile.faults, ["strip", "flag"]);

  const single = readTransfer(JSON.stringify({...demo, faults: ["fan"]}));
  assert.equal(single[0].key, null);
  assert.deepEqual(single[0].profile.faults, ["fan"]);

  // 空方案架与带坏标记的记录可正常走导入预览/收录。
  const shelf = emptyShelf();
  const result = importTransfer(shelf, rows, "new-only", time);
  assert.deepEqual(result.profiles[0].profile.faults, ["strip", "flag"]);
});
