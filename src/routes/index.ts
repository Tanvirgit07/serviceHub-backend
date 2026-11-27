import { Router } from "express";
import healthRouter from "../health/health.route.js";
import authRouter from "../modules/auth/auth.route.js";
import serviceRouter, { adminModerationRouter, adminServicesRouter, favoritesRouter, providerServicesRouter, publicServicesRouter } from "../modules/service/service.route.js";
import OrderRouter from "../modules/orders/order.route.js";
import b_profileRouter from "../modules/b_profile/b_profile.route.js";
import customerRouter from "../modules/customer/customer.route.js";
import providerRouter from "../modules/provider/provider.route.js";
import { authRateLimiter } from "../middlewares/rateLimit.middleware.js";
import maintenanceMode from "../middlewares/maintenance.middleware.js";
import blockInactiveAccounts from "../middlewares/blockInactive.middleware.js";
import meRouter from "../modules/me/me.route.js";
import adminCustomersRouter from "../modules/admin_customers/admin_customers.route.js";
import adminProvidersRouter from "../modules/admin_providers/admin_providers.route.js";
import adminStaffRouter from "../modules/admin_staff/admin_staff.route.js";
import adminRolesRouter from "../modules/admin_roles/admin_roles.route.js";
import { adminSettingsRouter, publicPlatformRouter } from "../modules/platform/admin_settings.route.js";
import { adminCategoriesRouter, adminCategoryRequestsRouter, providerCategoriesRouter, providerCategoryRequestsRouter, publicCategoriesRouter } from "../modules/categories/categories.route.js";
import { adminBusinessesRouter, adminVerificationsRouter, providerBusinessRouter, providerStaffRouter, publicProvidersRouter } from "../modules/business/business.route.js";
import { adminBookingsRouter, adminOrdersRouter, myOrdersRouter, ordersRouter, providerCalendarRouter, providerOrdersRouter, providerReschedulesRouter, serviceSlotsRouter } from "../modules/orders/booking.route.js";
import adminAuditRouter from "../modules/admin_audit/admin_audit.route.js";
import {
  adminCommissionsRouter, adminLedgerRouter, adminPaymentsRouter, adminPayoutsRouter, adminRefundsRouter, myPaymentsRouter, myRefundsRouter, orderRefundRouter,
  paymentsRouter, paymentWebhookRouter, providerEarningsRouter, providerPayoutMethodsRouter, providerPayoutsRouter, providerTransactionsRouter,
} from "../modules/payments/payments.route.js";
import { adminReviewsRouter, myReviewsRouter, orderReviewRouter, providerPublicReviewsRouter, providerReviewsRouter, reviewsRouter, serviceReviewsRouter } from "../modules/reviews/reviews.route.js";

const router = Router();

router.use("/health", healthRouter);

// Fetures routes 
router.use("/auth", authRateLimiter, authRouter)

// Public + never blocked by account state: the websites read the maintenance flag before anyone signs in
router.use("/public/platform", publicPlatformRouter)
router.use("/categories", publicCategoriesRouter)
router.use("/providers", providerPublicReviewsRouter)
router.use("/providers", publicProvidersRouter)
router.use("/services", serviceReviewsRouter)
router.use("/services", serviceSlotsRouter)
router.use("/services", publicServicesRouter)

// Phase 7 — the payment gateway's webhook: server-to-server (signature-verified, no login), so it also keeps working during maintenance
router.use("/payments/webhook", paymentWebhookRouter)

// Maintenance mode (Phase 2): public/customer/provider writes answer 503 while it is on
router.use(maintenanceMode)

// Everything below requires an account that is still allowed to use the platform
router.use(blockInactiveAccounts)
router.use("/service", serviceRouter)
router.use("/order", OrderRouter)
router.use("/orders", ordersRouter)
router.use("/orders", orderRefundRouter)
router.use("/orders", orderReviewRouter)
router.use("/reviews", reviewsRouter)
router.use("/payments", paymentsRouter)
router.use("/b_profile", b_profileRouter)
router.use("/customer", customerRouter)
// Phase 3 — must come before the legacy /provider/:id route
router.use("/provider/business", providerBusinessRouter)
router.use("/provider/staff", providerStaffRouter)
router.use("/provider/categories", providerCategoriesRouter)
router.use("/provider/category-requests", providerCategoryRequestsRouter)
// Phase 5 — before the legacy /provider/:id route as well
router.use("/provider/services", providerServicesRouter)
// Phase 6 — orders & bookings, also before the legacy /provider/:id route
router.use("/provider/orders", providerOrdersRouter)
router.use("/provider/reschedules", providerReschedulesRouter)
router.use("/provider/calendar", providerCalendarRouter)
// Phase 7 — earnings, transactions, payout methods & payouts
router.use("/provider/earnings", providerEarningsRouter)
router.use("/provider/transactions", providerTransactionsRouter)
router.use("/provider/payout-methods", providerPayoutMethodsRouter)
router.use("/provider/payouts", providerPayoutsRouter)
// Phase 8 — reviews
router.use("/provider/reviews", providerReviewsRouter)
router.use("/provider", providerRouter)

// Phase 1 — accounts, roles & admin user management
router.use("/me/favorites", favoritesRouter)
router.use("/me/orders", myOrdersRouter)
router.use("/me/payments", myPaymentsRouter)
router.use("/me/refunds", myRefundsRouter)
router.use("/me/reviews", myReviewsRouter)
router.use("/me", meRouter)
router.use("/admin/customers", adminCustomersRouter)
router.use("/admin/providers", adminProvidersRouter)
router.use("/admin/staff", adminStaffRouter)
router.use("/admin/roles", adminRolesRouter)

// Phase 2 — audit trail & platform settings
router.use("/admin/audit-logs", adminAuditRouter)
router.use("/admin/settings", adminSettingsRouter)

// Phase 3 — categories
router.use("/admin/categories", adminCategoriesRouter)
router.use("/admin/category-requests", adminCategoryRequestsRouter)

// Phase 4 — businesses & verification
router.use("/admin/businesses", adminBusinessesRouter)
router.use("/admin/verifications", adminVerificationsRouter)

// Phase 5 — services & moderation
router.use("/admin/services", adminServicesRouter)
router.use("/admin/moderation", adminModerationRouter)

// Phase 6 — orders & bookings
router.use("/admin/orders", adminOrdersRouter)
router.use("/admin/bookings", adminBookingsRouter)

// Phase 7 — payments, refunds, commissions, payouts & the ledger
router.use("/admin/payments", adminPaymentsRouter)
router.use("/admin/refunds", adminRefundsRouter)
router.use("/admin/commissions", adminCommissionsRouter)
router.use("/admin/payouts", adminPayoutsRouter)
router.use("/admin/ledger", adminLedgerRouter)

// Phase 8 — review moderation
router.use("/admin/reviews", adminReviewsRouter)

export default router;
