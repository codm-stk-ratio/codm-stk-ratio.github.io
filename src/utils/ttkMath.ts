export interface BodyPartStats {
  name: string;
  damage: number;
  probability: number; // 0 to 100
}

export interface AssumedHitInput {
  names: string[];
  damage: number;
  count: number;
}

export interface KillProbabilityResult {
  shots: number;
  probability: number; // 0 to 100
  cumulativeProbability: number; // 0 to 100
}

export interface KillCombinationPart {
  name: string;
  count: number;
  damage: number;
  assumed?: boolean;
}

export interface KillCombination {
  shots: number;
  parts: KillCombinationPart[];
}

export function calculateKillProbabilities(
  health: number,
  bodyParts: BodyPartStats[],
  maxShots: number = 20,
  assumedHits: Pick<AssumedHitInput, 'names' | 'count'>[] = []
): KillProbabilityResult[] {
  const EPSILON = 1e-9;
  const validParts = bodyParts.filter(p => p.damage > 0);
  if (validParts.length === 0) return [];

  const totalProb = validParts.reduce((sum, part) => sum + part.probability, 0);
  const parts = totalProb > 0
    ? validParts.filter(p => p.probability > 0).map(p => ({
        damage: p.damage,
        prob: p.probability / totalProb,
      }))
    : validParts.map(p => ({
        damage: p.damage,
        prob: 1 / validParts.length,
      }));

  // Build deterministic/conditional step distributions for each assumed shot
  const assumedStepDists: { damage: number; prob: number }[][] = [];
  for (const assumed of assumedHits) {
    if (assumed.count <= 0 || assumed.names.length === 0) continue;
    const nameSet = new Set(assumed.names);
    const matching = validParts.filter(p => nameSet.has(p.name));
    if (matching.length === 0) continue;

    const groupProbSum = matching.reduce((s, p) => s + p.probability, 0);
    const mergedByDmg = new Map<number, number>();
    for (const m of matching) {
      const weight = groupProbSum > 0 ? m.probability / groupProbSum : 1 / matching.length;
      mergedByDmg.set(m.damage, (mergedByDmg.get(m.damage) || 0) + weight);
    }
    const stepDist = Array.from(mergedByDmg.entries())
      .filter(([, prob]) => prob > 0)
      .map(([damage, prob]) => ({ damage, prob }));

    for (let i = 0; i < assumed.count; i++) {
      assumedStepDists.push(stepDist);
    }
  }

  let currentDp = new Map<number, number>();
  currentDp.set(0, 1.0);

  const results: KillProbabilityResult[] = [];
  let cumulative = 0;
  const totalMaxShots = assumedStepDists.length + maxShots;

  for (let n = 1; n <= totalMaxShots; n++) {
    const nextDp = new Map<number, number>();
    let probKilledThisShot = 0;
    const stepParts = n <= assumedStepDists.length ? assumedStepDists[n - 1] : parts;

    for (const [dmg, prob] of currentDp.entries()) {
      if (dmg >= health) continue;

      for (const part of stepParts) {
        const newDmg = dmg + part.damage;
        const transitionProb = prob * part.prob;

        if (newDmg >= health - EPSILON) {
          probKilledThisShot += transitionProb;
        } else {
          nextDp.set(newDmg, (nextDp.get(newDmg) || 0) + transitionProb);
        }
      }
    }

    cumulative += probKilledThisShot;
    results.push({
      shots: n,
      probability: probKilledThisShot * 100,
      cumulativeProbability: cumulative * 100
    });

    currentDp = nextDp;

    if (cumulative >= 0.9999) {
      break;
    }
  }

  return results;
}

const CANONICAL_PART_ORDER = ['HEAD', 'CHEST', 'STOMACH', 'UPPER ARM', 'LOWER ARM', 'LEG'];

export function collapseBodyPartNames(partSet: Set<string>): string[] {
  const result: string[] = [];
  const hasUpperArm = partSet.has('UPPER ARM');
  const hasLowerArm = partSet.has('LOWER ARM');

  for (const part of CANONICAL_PART_ORDER) {
    if (part === 'UPPER ARM' || part === 'LOWER ARM') {
      if (hasUpperArm && hasLowerArm) {
        if (part === 'UPPER ARM') result.push('ARM');
        continue;
      }
    }
    if (partSet.has(part)) {
      result.push(part);
    }
  }

  for (const part of partSet) {
    if (!CANONICAL_PART_ORDER.includes(part)) {
      result.push(part);
    }
  }

  return result;
}

export function formatPartSetLabel(
  applicableSet: Set<string>,
  allActivePartNames: string[]
): string {
  if (allActivePartNames.length > 0 && applicableSet.size === allActivePartNames.length) {
    return 'ANY_PART';
  }

  const collapsedApplicable = collapseBodyPartNames(applicableSet);
  const excludedSet = new Set(allActivePartNames.filter((name) => !applicableSet.has(name)));
  const collapsedExcluded = collapseBodyPartNames(excludedSet);

  // Use concise exclusion when omitting a single body group is shorter than listing 3+ parts
  if (collapsedExcluded.length === 1 && collapsedApplicable.length >= 3) {
    return `EXCEPT:${collapsedExcluded[0]}`;
  }

  return collapsedApplicable.join('/');
}

function getLabelForDamage(
  reqDmg: number,
  uniqueDamages: number[],
  dmgGroups: Map<number, string[]>,
  allActivePartNames: string[]
): string {
  const applicableSet = new Set<string>();

  for (const dmg of uniqueDamages) {
    if (dmg >= reqDmg) {
      for (const name of dmgGroups.get(dmg)!) {
        applicableSet.add(name);
      }
    }
  }

  return formatPartSetLabel(applicableSet, allActivePartNames);
}

function resolveAssumedShots(
  health: number,
  assumedHits: AssumedHitInput[],
  allActivePartNames: string[]
): {
  killedEarly: boolean;
  assumedShots: number;
  assumedParts: KillCombinationPart[];
  remainingHealth: number;
} {
  const EPSILON = 1e-9;
  let runningDmg = 0;
  let runningShots = 0;
  const assumedParts: KillCombinationPart[] = [];

  for (const item of assumedHits) {
    if (item.count <= 0 || item.damage <= 0 || item.names.length === 0) continue;
    const label = formatPartSetLabel(new Set(item.names), allActivePartNames);
    let usedCount = 0;
    for (let s = 0; s < item.count; s++) {
      runningDmg += item.damage;
      runningShots += 1;
      usedCount += 1;
      if (runningDmg >= health - EPSILON) {
        assumedParts.push({
          name: label,
          count: usedCount,
          damage: item.damage,
          assumed: true,
        });
        return {
          killedEarly: true,
          assumedShots: runningShots,
          assumedParts,
          remainingHealth: 0,
        };
      }
    }
    assumedParts.push({
      name: label,
      count: usedCount,
      damage: item.damage,
      assumed: true,
    });
  }

  return {
    killedEarly: false,
    assumedShots: runningShots,
    assumedParts,
    remainingHealth: health - runningDmg,
  };
}

function calculateExtremeSTK(
  health: number,
  bodyParts: BodyPartStats[],
  assumedHits: AssumedHitInput[],
  bound: 'min' | 'max'
): number {
  const EPSILON = 1e-9;
  const activeParts = bodyParts.filter(p => p.damage > 0);
  if (activeParts.length === 0) return 0;
  const refDmg = bound === 'min'
    ? Math.max(...activeParts.map(p => p.damage))
    : Math.min(...activeParts.map(p => p.damage));
  const allActivePartNames = Array.from(new Set(activeParts.map(p => p.name)));

  const resolved = resolveAssumedShots(health, assumedHits, allActivePartNames);
  if (resolved.killedEarly) {
    return resolved.assumedShots;
  }
  return resolved.assumedShots + Math.ceil((resolved.remainingHealth - EPSILON) / refDmg);
}

export function calculateMinSTK(
  health: number,
  bodyParts: BodyPartStats[],
  assumedHits: AssumedHitInput[] = []
): number {
  return calculateExtremeSTK(health, bodyParts, assumedHits, 'min');
}

export function calculateMaxSTK(
  health: number,
  bodyParts: BodyPartStats[],
  assumedHits: AssumedHitInput[] = []
): number {
  return calculateExtremeSTK(health, bodyParts, assumedHits, 'max');
}

function rankAndOrderCombinations(
  combos: { comb: { dmg: number; count: number }[]; mapped: KillCombination }[],
  uniqDamages: number[],
  dmgProbSum: Map<number, number>,
  totalProb: number
): KillCombination[] {
  if (combos.length <= 4) {
    return combos.map(item => item.mapped);
  }

  const tierAtLeast = new Map<number, number>();
  let runningProb = 0;
  for (const d of uniqDamages) {
    runningProb += totalProb > 0 ? (dmgProbSum.get(d) || 0) / totalProb : 1 / uniqDamages.length;
    tierAtLeast.set(d, runningProb);
  }

  const maxShots = combos.reduce(
    (max, item) => Math.max(max, item.comb.reduce((sum, c) => sum + c.count, 0)),
    0
  );
  const logFact: number[] = [0];
  for (let i = 1; i <= maxShots; i++) {
    logFact[i] = logFact[i - 1] + Math.log(i);
  }

  const scored = combos.map((item, origIdx) => {
    const rShots = item.comb.reduce((sum, c) => sum + c.count, 0);
    let logProb = logFact[rShots] || 0;
    let zeroProbShots = 0;

    for (const c of item.comb) {
      logProb -= logFact[c.count] || 0;
      const p = tierAtLeast.get(c.dmg) ?? 0;
      if (p <= 0) {
        zeroProbShots += c.count;
        logProb += c.count * Math.log(0.03);
      } else {
        logProb += c.count * Math.log(p);
      }
    }

    const terms = item.comb.length;
    const bucket = (terms <= 2 && zeroProbShots <= 1)
      ? 0
      : zeroProbShots === 0
        ? 1
        : zeroProbShots === 1
          ? 2
          : 3;

    return { mapped: item.mapped, bucket, terms, logProb, origIdx };
  });

  scored.sort((a, b) =>
    (a.bucket - b.bucket) ||
    (a.terms - b.terms) ||
    (b.logProb - a.logProb) ||
    (a.origIdx - b.origIdx)
  );

  return scored.map(s => s.mapped);
}

export function calculateCombinations(
  health: number,
  bodyParts: BodyPartStats[],
  maxCombinationShots: number = 20,
  assumedHits: AssumedHitInput[] = []
): Record<number, KillCombination[]> {
  const EPSILON = 1e-9;
  // Group by damage to reduce duplicates (e.g. if Stomach and Arms have same damage, treat as one)
  const dmgGroups = new Map<number, string[]>();
  const dmgProbSum = new Map<number, number>();
  let totalProb = 0;
  for (const part of bodyParts) {
    const dmg = part.damage;
    if (dmg <= 0) continue;
    if (!dmgGroups.has(dmg)) dmgGroups.set(dmg, []);
    dmgGroups.get(dmg)!.push(part.name);
    dmgProbSum.set(dmg, (dmgProbSum.get(dmg) || 0) + Math.max(0, part.probability));
    totalProb += Math.max(0, part.probability);
  }

  // Sort damages descending
  const uniqueDamages = Array.from(dmgGroups.keys()).sort((a, b) => b - a);
  const minDamage = uniqueDamages[uniqueDamages.length - 1];
  
  if (!minDamage) return {};

  const allActivePartNames = Array.from(
    new Set(bodyParts.filter(p => p.damage > 0).map(p => p.name))
  );

  const resolved = resolveAssumedShots(health, assumedHits, allActivePartNames);
  if (resolved.killedEarly) {
    return {
      [resolved.assumedShots]: [{
        shots: resolved.assumedShots,
        parts: resolved.assumedParts,
      }],
    };
  }

  const k = resolved.assumedShots;
  const targetHealth = resolved.remainingHealth;
  const actualMaxShots = Math.ceil((targetHealth - EPSILON) / minDamage);
  const maxRemainingShots = Math.min(actualMaxShots, Math.max(1, maxCombinationShots - k));
  const rawByStk: Record<number, { comb: { dmg: number; count: number }[]; mapped: KillCombination }[]> = {};
  
  let iterations = 0;
  const MAX_ITERATIONS = 60000; // Fail-safe to prevent browser hang on low-end phones

  const findCombs = (
    index: number,
    currentCount: number,
    currentSum: number,
    currentCombination: { dmg: number; count: number }[]
  ) => {
    if (iterations++ > MAX_ITERATIONS) return;

    // If we've reached or exceeded targetHealth
    if (currentSum >= targetHealth - EPSILON) {
      
      // The condition for a "minimal" kill combination: removing the smallest shot does NOT kill
      const minDmgInComb = currentCombination[currentCombination.length - 1].dmg;
      
      if (currentSum - minDmgInComb < targetHealth - EPSILON) {
        
        // Ensure it is a "boundary" combination: 
        // Lowering ANY single shot to the NEXT available lower damage tier must drop the sum below targetHealth.
        // If it doesn't, this combination is redundant (a strictly better version of another valid combination).
        let isBoundary = true;
        
        for (let i = 0; i < currentCombination.length; i++) {
          const dmg = currentCombination[i].dmg;
          const nextSmallerIndex = uniqueDamages.indexOf(dmg) + 1;
          
          if (nextSmallerIndex < uniqueDamages.length) {
            const lowerDmg = uniqueDamages[nextSmallerIndex];
            const downgradedSum = currentSum - dmg + lowerDmg;
            
            if (downgradedSum >= targetHealth - EPSILON) {
              isBoundary = false;
              break;
            }
          }
        }

        if (isBoundary) {
          const totalCount = k + currentCount;
          if (!rawByStk[totalCount]) rawByStk[totalCount] = [];

          const mappedParts: KillCombinationPart[] = [
            ...resolved.assumedParts,
            ...currentCombination.map(c => ({
              damage: c.dmg,
              count: c.count,
              name: getLabelForDamage(c.dmg, uniqueDamages, dmgGroups, allActivePartNames)
            })),
          ];

          rawByStk[totalCount].push({
            comb: currentCombination.map(c => ({ ...c })),
            mapped: {
              shots: totalCount,
              parts: mappedParts,
            },
          });
        }
      }
      return;
    }

    if (index >= uniqueDamages.length || currentCount >= maxRemainingShots) return;

    const dmg = uniqueDamages[index];
    if (currentSum + (maxRemainingShots - currentCount) * dmg < targetHealth - EPSILON) return;

    const maxPicks = Math.min(
      maxRemainingShots - currentCount,
      Math.max(1, Math.ceil((targetHealth - currentSum - EPSILON) / dmg))
    );
    const nextMaxDmg = index + 1 < uniqueDamages.length ? uniqueDamages[index + 1] : 0;

    for (let count = maxPicks; count >= 0; count--) {
      const remShots = maxRemainingShots - (currentCount + count);
      if (currentSum + count * dmg + remShots * nextMaxDmg < targetHealth - EPSILON) break;

      if (count > 0) {
        currentCombination.push({ dmg, count });
      }
      
      findCombs(index + 1, currentCount + count, currentSum + (dmg * count), currentCombination);
      
      if (count > 0) {
        currentCombination.pop();
      }
    }
  };

  findCombs(0, 0, 0, []);

  const combinations: Record<number, KillCombination[]> = {};
  for (const stkKey of Object.keys(rawByStk)) {
    const stk = Number(stkKey);
    combinations[stk] = rankAndOrderCombinations(rawByStk[stk], uniqueDamages, dmgProbSum, totalProb);
  }

  return combinations;
}
