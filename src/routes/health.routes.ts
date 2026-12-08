import { Router } from 'express';
import { getHealth, getReadiness } from '../controllers/health.controller.js';

/** Health checks for hosting platforms and load balancers (see health.controller.ts). */
export const healthRoutes: Router = Router();

healthRoutes.get('/', getHealth); // alive?
healthRoutes.get('/ready', getReadiness); // ready to serve?
