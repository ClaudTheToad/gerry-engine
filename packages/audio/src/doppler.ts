export interface DopplerSettings {
  enabled: boolean;
  factor: number;
  speedOfSound: number;
  minRatio: number;
  maxRatio: number;
}

export function createDefaultDopplerSettings(): DopplerSettings {
  return {
    enabled: false,
    factor: 1.0,
    speedOfSound: 343.3,
    minRatio: 0.5,
    maxRatio: 2.0,
  };
}

/**
 * Computes zero-GC Doppler pitch multiplier from radial velocities along the listener->source line of sight.
 */
export function computeDopplerPitch(
  lxM: number,
  lyM: number,
  lzM: number,
  lvxMs: number,
  lvyMs: number,
  lvzMs: number,
  sxM: number,
  syM: number,
  szM: number,
  svxMs: number,
  svyMs: number,
  svzMs: number,
  basePitch: number,
  settings: Readonly<DopplerSettings>,
): number {
  if (!settings.enabled || settings.factor <= 0) {
    return basePitch;
  }
  const dx = sxM - lxM;
  const dy = syM - lyM;
  const dz = szM - lzM;
  const dist = Math.hypot(dx, dy, dz);
  if (!(dist > 1e-4)) {
    return basePitch;
  }

  const invD = 1 / dist;
  const ux = dx * invD;
  const uy = dy * invD;
  const uz = dz * invD;

  const vListenerToward = lvxMs * ux + lvyMs * uy + lvzMs * uz;
  const vSourceAway = svxMs * ux + svyMs * uy + svzMs * uz;

  const c = Math.max(20, settings.speedOfSound);
  const maxRel = c * 0.85;
  const vL = Math.max(-maxRel, Math.min(maxRel, vListenerToward));
  const vS = Math.max(-maxRel, Math.min(maxRel, vSourceAway));

  const rawRatio = (c + vL) / (c + vS);
  const scaled = 1 + settings.factor * (rawRatio - 1);
  const clamped = Math.max(settings.minRatio, Math.min(settings.maxRatio, scaled));
  return basePitch * clamped;
}
