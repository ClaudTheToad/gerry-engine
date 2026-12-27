export type SliceDifficulty = 'story' | 'normal' | 'stress' | 'mobile';

export type CaptionScale = 'sm' | 'md' | 'lg';

export interface AccessibilitySettings {
  readonly reduceEffects: boolean;
  readonly autoFire: boolean;
  readonly aimAssist: boolean;
  readonly captionScale: CaptionScale;
  readonly soundRadarEnabled: boolean;
}

export const DEFAULT_ACCESSIBILITY_SETTINGS: AccessibilitySettings = {
  reduceEffects: false,
  autoFire: false,
  aimAssist: false,
  captionScale: 'md',
  soundRadarEnabled: true,
};

export const SLICE_STRINGS = {
  title: {
    heading: 'THE VAULT DOOR',
    subtitle: '3 minutes. Headphones recommended.',
    play: 'Play',
    watchRun: 'Watch the run',
    stressArena: 'Stress Arena (50k)',
    difficultyLabel: 'Difficulty',
    accessibilityTitle: 'Accessibility',
  },
  difficulties: {
    story: 'Story (3,000 bullets)',
    normal: 'Normal (6,500 bullets)',
    stress: 'Stress (10,000 bullets)',
    mobile: 'Mobile (3,500 bullets)',
  } as const satisfies Record<SliceDifficulty, string>,
  hud: {
    hpLabel: 'HP',
    pulseLabel: 'PULSE [Q]',
    dashLabel: 'DASH [SHIFT]',
    ready: 'READY',
    bulletsLabel: 'LIVE BULLETS',
    scoreLabel: 'SCORE',
    bossName: 'THE WARDEN',
    radarAriaLabel: 'Directional Sound Radar',
  },
  phases: {
    0: 'TRAINING: LOOK, MOVE, FIRE',
    1: 'CORRIDOR: LISTEN BEYOND THE EAST WALL',
    2: 'BREACH THE VAULT DOOR [E]',
    3: 'WAVE 1: WEAVE THE CURTAIN — PULSE [Q]',
    4: 'WAVE 2: HUSK RUSH — DASH [SHIFT]',
    5: 'BOSS: DESTROY THE WARDEN CORE',
    6: 'VAULT CLEARED',
    7: 'DOWN',
  } as const satisfies Record<number, string>,
  end: {
    winHeading: 'VAULT CLEARED',
    loseHeading: 'DOWN',
    overrunHeading: 'OVERRUN',
    timeLabel: 'Time',
    scoreLabel: 'Score',
    bestLabel: 'Best',
    killsLabel: 'Kills',
    cancelledLabel: 'Bullets Cancelled',
    restart: 'Restart (R)',
    copyResult: 'Copy Result',
    copied: 'Copied!',
  },
  pause: {
    restart: 'Restart Run',
    difficultyLabel: 'Difficulty',
    accessibilityHeading: 'Accessibility',
    reduceEffects: 'Reduce Effects',
    autoFire: 'Auto-Fire',
    aimAssist: 'Aim Assist',
    captionScale: 'Caption Size',
  },
  touch: {
    stickLabel: 'Movement Stick',
    lookLabel: 'Drag to Look',
    fire: 'FIRE',
    pulse: 'PULSE',
    dash: 'DASH',
    interact: 'BREACH',
    pause: 'PAUSE',
  },
} as const;
