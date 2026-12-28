import { hostGameWorker } from '@gerry-engine/gameplay/worker';

hostGameWorker(() => import('./foundry.game'));
