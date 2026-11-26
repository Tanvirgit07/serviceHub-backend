import { Router } from "express";
import healthRouter from "../health/health.route.js";
import authRouter from "../modules/auth/auth.route.js";
import serviceRouter from "../modules/service/service.route.js";
import OrderRouter from "../modules/orders/order.route.js";
import b_profileRouter from "../modules/b_profile/b_profile.route.js";
import customerRouter from "../modules/customer/customer.route.js";
import providerRouter from "../modules/provider/provider.route.js";
import { authRateLimiter } from "../middlewares/rateLimit.middleware.js";
import blockInactiveAccounts from "../middlewares/blockInactive.middleware.js";
import meRouter from "../modules/me/me.route.js";
import adminCustomersRouter from "../modules/admin_customers/admin_customers.route.js";
import adminProvidersRouter from "../modules/admin_providers/admin_providers.route.js";
import adminStaffRouter from "../modules/admin_staff/admin_staff.route.js";
import adminRolesRouter from "../modules/admin_roles/admin_roles.route.js";

const router = Router();

router.use("/health", healthRouter);

// Fetures routes 
router.use("/auth", authRateLimiter, authRouter)

// Everything below requires an account that is still allowed to use the platform
router.use(blockInactiveAccounts)
router.use("/service", serviceRouter)
router.use("/order", OrderRouter)
router.use("/b_profile", b_profileRouter)
router.use("/customer", customerRouter)
router.use("/provider", providerRouter)

// Phase 1 — accounts, roles & admin user management
router.use("/me", meRouter)
router.use("/admin/customers", adminCustomersRouter)
router.use("/admin/providers", adminProvidersRouter)
router.use("/admin/staff", adminStaffRouter)
router.use("/admin/roles", adminRolesRouter)

export default router;
