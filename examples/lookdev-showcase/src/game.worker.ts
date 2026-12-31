import { hostGameWorker } from '@gerry-engine/gameplay/worker';

hostGameWorker(() => import('./game'));
