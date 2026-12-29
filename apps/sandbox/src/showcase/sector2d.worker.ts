import { hostGameWorker } from '@gerry-engine/gameplay/worker';

hostGameWorker(() => import('./sector2d.game'));
