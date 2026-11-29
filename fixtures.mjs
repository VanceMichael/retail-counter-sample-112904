/**
 * 测试用的最小交换资料。固定一宗案：一个工厂、一个批次、一个箱，
 * 默认一份已确认不合格报告，便于逐步替换成边界场景。
 */
export function baseRecords() {
  return {
    lots: [{ id: 'P1', factory: 'mill-a', package: 'outer-X' }],
    cases: [{ id: 'C1', shop: 'shop-a', reported_lot: 'P1', box: 'BX1' }],
    samples: [
      { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    ],
    lab_reports: [
      { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
    ],
    inventory: [
      {
        id: 'I1',
        box: 'BX1',
        lot: 'P1',
        place: 'shop-a',
        quantity: 5,
        state: 'on_hand',
        buyer: null,
      },
    ],
    changes: [],
  };
}

export function clone(value) {
  return structuredClone(value);
}
