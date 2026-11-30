import { Router } from "express";
import { authController } from "./auth.controller.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { authValidation } from "./auth.validation.js";

const authRouter = Router();

authRouter.post('/signup', validateRequest(authValidation.signupSchema), authController.signup);
authRouter.post('/signin', validateRequest(authValidation.signinSchema), authController.signin);
authRouter.post('/admin/signin', validateRequest(authValidation.signinSchema), authController.adminSignin);
authRouter.post('/forgot-password', validateRequest(authValidation.forgotPasswordSchema), authController.forgotPassword);
authRouter.post('/reset-password', validateRequest(authValidation.resetPasswordSchema), authController.resetPassword);
authRouter.post('/refresh', validateRequest(authValidation.refreshTokenSchema), authController.refreshAccessToken);
authRouter.post('/logout', validateRequest(authValidation.refreshTokenSchema), authController.logout);
authRouter.get('/staff-invite/:token', authController.getStaffInvite);
authRouter.post('/staff-invite/accept', validateRequest(authValidation.acceptStaffInviteSchema), authController.acceptStaffInvite);

export default authRouter;