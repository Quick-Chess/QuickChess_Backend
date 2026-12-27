import { Router } from 'express';
import { getHealthHandler, getReadinessHandler } from '../controllers/health.controller.js';

/** Health checks (see health.controller.ts). */
export const healthRouter: Router = Router();

healthRouter.get('/', getHealthHandler); // alive?
healthRouter.get('/ready', getReadinessHandler); // ready to serve?
