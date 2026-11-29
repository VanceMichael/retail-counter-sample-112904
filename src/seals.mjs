export const HANDOFF_CONFIRMED = 'confirmed';
export const HANDOFF_UNCONFIRMED = 'unconfirmed';

/**
 * 封样交接状态。封样记录自带的 handoff 是初始状态，后到的
 * seal_review 更正覆盖它；只有 handoff=confirmed 才算交接成立。
 */
export function sampleHandoff(sample, changes = []) {
  let handoff = sample.handoff ?? HANDOFF_UNCONFIRMED;
  for (const change of changes) {
    if (change.action !== 'seal_review' && change.action !== 'reseal') continue;
    if (change.sample !== sample.id) continue;
    if (change.handoff) handoff = change.handoff;
  }
  return handoff;
}

/**
 * 换封版本。样本记录上的 seal_rev 是接收时的版本；后到的
 * seal_review 若明确给出 seal_rev，则以新版本为准。
 * 明确标为 reseal 的认可换封每发生一次增一版。
 */
export function sampleSealRevision(sample, changes = []) {
  let revision = Number.isInteger(sample.seal_rev) ? sample.seal_rev : 1;
  for (const change of changes) {
    if (change.sample !== sample.id) continue;
    if (change.action === 'seal_review') {
      if (Number.isInteger(change.seal_rev)) revision = change.seal_rev;
    } else if (change.action === 'reseal' && change.handoff === HANDOFF_CONFIRMED) {
      revision += 1;
    }
  }
  return revision;
}

export function hasConfirmedHandoff(sample, changes = []) {
  return sampleHandoff(sample, changes) === HANDOFF_CONFIRMED;
}

export function handoffHistory(sample, changes = []) {
  const history = [
    {
      change: null,
      action: null,
      handoff: sample.handoff ?? HANDOFF_UNCONFIRMED,
      seal_rev: Number.isInteger(sample.seal_rev) ? sample.seal_rev : 1,
    },
  ];
  for (const change of changes) {
    if (change.sample !== sample.id) continue;
    if (change.action !== 'seal_review' && change.action !== 'reseal') continue;
    const previous = history.at(-1);
    history.push({
      change: change.id,
      action: change.action,
      handoff: change.handoff ?? previous.handoff,
      seal_rev:
        Number.isInteger(change.seal_rev)
          ? change.seal_rev
          : change.action === 'reseal' && change.handoff === HANDOFF_CONFIRMED
            ? previous.seal_rev + 1
            : previous.seal_rev,
    });
  }
  return history;
}
