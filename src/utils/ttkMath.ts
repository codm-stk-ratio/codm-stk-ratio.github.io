export interface BodyPartStats {
  name: string;
  damage: number;
  probability: number; // 0 to 100
}

export interface KillProbabilityResult {
  shots: number;
  probability: number; // 0 to 100
  cumulativeProbability: number; // 0 to 100
}

export interface KillCombination {
  shots: number;
  parts: { name: string; count: number; damage: number }[];
}

export function calculateKillProbabilities(
  health: number,
  bodyParts: BodyPartStats[],
  maxShots: number = 20
): KillProbabilityResult[] {
  // Normalize probabilities to sum to 1
  const totalProb = bodyParts.reduce((sum, part) => sum + part.probability, 0);
  if (totalProb === 0) return [];

  const EPSILON = 1e-9;
  const parts = bodyParts.map(p => ({
    damage: p.damage,
    prob: p.probability / totalProb
  })).filter(p => p.damage > 0);

  if (parts.length === 0) return [];

  let currentDp = new Map<number, number>();
  currentDp.set(0, 1.0); 

  const results: KillProbabilityResult[] = [];
  let cumulative = 0;

  for (let n = 1; n <= maxShots; n++) {
    const nextDp = new Map<number, number>();
    let probKilledThisShot = 0;

    for (const [dmg, prob] of currentDp.entries()) {
      if (dmg >= health) continue;

      for (const part of parts) {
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

function collapseBodyPartNames(partSet: Set<string>): string[] {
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

  if (applicableSet.size === allActivePartNames.length) {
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

export function calculateCombinations(health: number, bodyParts: BodyPartStats[], maxCombinationShots: number = 20): Record<number, KillCombination[]> {
  const EPSILON = 1e-9;
  // Group by damage to reduce duplicates (e.g. if Stomach and Arms have same damage, treat as one)
  const dmgGroups = new Map<number, string[]>();
  for (const part of bodyParts) {
    const dmg = part.damage;
    if (dmg <= 0) continue;
    if (!dmgGroups.has(dmg)) dmgGroups.set(dmg, []);
    dmgGroups.get(dmg)!.push(part.name);
  }

  // Sort damages descending
  const uniqueDamages = Array.from(dmgGroups.keys()).sort((a, b) => b - a);
  const minDamage = uniqueDamages[uniqueDamages.length - 1];
  
  if (!minDamage) return {};

  const actualMaxShots = Math.ceil(health / minDamage);
  const maxShots = Math.min(actualMaxShots, maxCombinationShots);
  const combinations: Record<number, KillCombination[]> = {};
  
  let iterations = 0;
  const MAX_ITERATIONS = 50000; // Fail-safe to prevent browser hang on low-end phones

  const allActivePartNames = Array.from(
    new Set(bodyParts.filter(p => p.damage > 0).map(p => p.name))
  );

  const findCombs = (
    index: number,
    currentCount: number,
    currentSum: number,
    currentCombination: { dmg: number; count: number }[]
  ) => {
    if (iterations++ > MAX_ITERATIONS) return;

    // If we've reached or exceeded health
    if (currentSum >= health - EPSILON) {
      
      // The condition for a "minimal" kill combination: removing the smallest shot does NOT kill
      const minDmgInComb = currentCombination[currentCombination.length - 1].dmg;
      
      if (currentSum - minDmgInComb < health - EPSILON) {
        
        // Ensure it is a "boundary" combination: 
        // Lowering ANY single shot to the NEXT available lower damage tier must drop the sum below health.
        // If it doesn't, this combination is redundant (a strictly better version of another valid combination).
        let isBoundary = true;
        
        for (let i = 0; i < currentCombination.length; i++) {
          const dmg = currentCombination[i].dmg;
          const nextSmallerIndex = uniqueDamages.indexOf(dmg) + 1;
          
          if (nextSmallerIndex < uniqueDamages.length) {
            const lowerDmg = uniqueDamages[nextSmallerIndex];
            const downgradedSum = currentSum - dmg + lowerDmg;
            
            if (downgradedSum >= health - EPSILON) {
              isBoundary = false;
              break;
            }
          }
        }

        if (isBoundary) {
          if (!combinations[currentCount]) combinations[currentCount] = [];
          
          combinations[currentCount].push({
            shots: currentCount,
            parts: currentCombination.map(c => ({
              damage: c.dmg,
              count: c.count,
              name: getLabelForDamage(c.dmg, uniqueDamages, dmgGroups, allActivePartNames)
            }))
          });
        }
      }
      return;
    }

    if (index >= uniqueDamages.length || currentCount >= maxShots) return;

    const dmg = uniqueDamages[index];
    // Max times we could potentially pick this damage
    const maxPicks = Math.ceil((health - currentSum) / dmg);

    for (let count = maxPicks; count >= 0; count--) {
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

  return combinations;
}
