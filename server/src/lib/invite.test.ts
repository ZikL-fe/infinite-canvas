import { describe, expect, it } from "bun:test";

import { capClawbackToAvailable, type PlannedClawbackLot } from "./invite.ts";

describe("capClawbackToAvailable", () => {
  const lots: PlannedClawbackLot[] = [
    {
      recordId: "lot-2",
      inviterUserId: "inviter-1",
      sourceAmount: 400,
      rebatePercent: 25,
      plannedCredits: 100,
      prevReclaimedSource: 0,
      prevReclaimedCredits: 0,
    },
    {
      recordId: "lot-1",
      inviterUserId: "inviter-1",
      sourceAmount: 200,
      rebatePercent: 10,
      plannedCredits: 20,
      prevReclaimedSource: 0,
      prevReclaimedCredits: 0,
    },
  ];

  it("可用余额充足时全额扣回各批次计划金额", () => {
    const res = capClawbackToAvailable(lots, 500);
    expect(res.plannedClawback).toBe(120);
    expect(res.actualDeduct).toBe(120);
    expect(res.actualSourceTotal).toBe(600);
    expect(res.cappedAtZero).toBe(false);
    expect(res.lots.map((l) => ({ id: l.recordId, credits: l.actualCredits, source: l.actualSource }))).toEqual([
      { id: "lot-2", credits: 100, source: 400 },
      { id: "lot-1", credits: 20, source: 200 },
    ]);
  });

  it("可用余额不足时按 LIFO 截断并将台账 actualCredits 与 actualSource 按比例封顶", () => {
    const res = capClawbackToAvailable(lots, 30);
    expect(res.plannedClawback).toBe(120);
    expect(res.actualDeduct).toBe(30);
    expect(res.actualSourceTotal).toBe(120);
    expect(res.cappedAtZero).toBe(true);
    expect(res.lots.map((l) => ({ id: l.recordId, credits: l.actualCredits, source: l.actualSource }))).toEqual([
      { id: "lot-2", credits: 30, source: 120 },
      { id: "lot-1", credits: 0, source: 0 },
    ]);
  });

  it("可用余额跨批次部分覆盖时仅扣减前一批次全额与下一批次部分金额", () => {
    const res = capClawbackToAvailable(lots, 110);
    expect(res.plannedClawback).toBe(120);
    expect(res.actualDeduct).toBe(110);
    expect(res.actualSourceTotal).toBe(500);
    expect(res.cappedAtZero).toBe(true);
    expect(res.lots.map((l) => ({ id: l.recordId, credits: l.actualCredits, source: l.actualSource }))).toEqual([
      { id: "lot-2", credits: 100, source: 400 },
      { id: "lot-1", credits: 10, source: 100 },
    ]);
  });

  it("可用余额为 0（例如全部余额已被 AI 任务预占）时实际扣回为 0 且不虚增已扣回台账", () => {
    const res = capClawbackToAvailable(lots, 0);
    expect(res.plannedClawback).toBe(120);
    expect(res.actualDeduct).toBe(0);
    expect(res.actualSourceTotal).toBe(0);
    expect(res.cappedAtZero).toBe(true);
    expect(res.lots.every((l) => l.actualCredits === 0 && l.actualSource === 0)).toBe(true);
  });
});
