import { Request, Response } from "express";
import catchAsync from "../../utils/catchAsync.js";
import { authService } from "./auth.service.js";
import { audit } from "../../utils/audit.js";
import AppError from "../../errors/AppError.js";
import sendResponse from "../../utils/sendResponse.js";
import type { SignupDto, SigninDto, RefreshTokenDto, ForgotPasswordDto, ResetPasswordDto, AcceptStaffInviteDto } from "./auth.validation.js";

const signup = catchAsync(async (req: Request, res: Response) => {
    // validateRequest middleware-এর পর req.body হলো Zod-parsed SignupDto
    const dto = req.body as SignupDto;
    const result = await authService.signup(dto);
    sendResponse(res, {
        statusCode : 201,
        message : "Account created successfuly!",
        data: result
    })
})

const signin = catchAsync(async (req: Request, res: Response) => {
    const dto = req.body as SigninDto;
    const result = await authService.signin(dto);
    sendResponse(res, {
        statusCode : 200,
        message : "Signin successfuly!",
        data: result
    })
})

const adminSignin = catchAsync(async (req: Request, res: Response) => {
    const dto = req.body as SigninDto;
    const ctx = { actorRole: "ADMIN", entityType: "Session", entityLabel: "Admin sign in", ip: req.ip, userAgent: req.get("user-agent") ?? undefined, requestId: req.id };
    let result;
    try {
        result = await authService.adminSignin(dto);
    } catch (err) {
        // Only 4xx outcomes (bad credentials, suspended...) are security-relevant; never log the password.
        if (err instanceof AppError && err.statusCode < 500) {
            await audit({ ...ctx, actorName: dto.email.trim().toLowerCase(), action: "auth.signin_failed", after: { reason: err.message } });
        }
        throw err;
    }
    await audit({ ...ctx, actorId: result.account.id, actorName: result.account.name, action: "auth.signin" });
    sendResponse(res, { statusCode: 200, message: "Signin successfully!", data: result });
})

const forgotPassword = catchAsync(async (req: Request, res: Response) => {
    const data = await authService.forgotPassword(req.body as ForgotPasswordDto);
    sendResponse(res, { statusCode: 200, message: "If an account exists for this email, a reset link has been sent.", data: data ?? undefined });
})

const resetPassword = catchAsync(async (req: Request, res: Response) => {
    await authService.resetPassword(req.body as ResetPasswordDto);
    sendResponse(res, { statusCode: 200, message: "Password updated. You can now sign in." });
})

const refreshAccessToken = catchAsync(
  async (req: Request, res: Response) => {
    const { refreshToken } = req.body as RefreshTokenDto;

    const result = await authService.refreshAccessToken(refreshToken);

    sendResponse(res, {
      statusCode: 200,
      message: "Access token refreshed successfully",
      data: result,
    });
  },
);

const logout = catchAsync(
  async (req: Request, res: Response) => {
    const { refreshToken } = req.body as RefreshTokenDto;

    await authService.logout(refreshToken);

    sendResponse(res, {
      statusCode: 200,
      message: "Logout successful",
      data: null,
    });
  },
);


const getStaffInvite = catchAsync(async (req: Request, res: Response) => {
    const token = String(req.params.token ?? "");
    const data = await authService.getStaffInvite(token);
    sendResponse(res, { statusCode: 200, message: "Invitation details fetched", data });
});

const acceptStaffInvite = catchAsync(async (req: Request, res: Response) => {
    const data = await authService.acceptStaffInvite(req.body as AcceptStaffInviteDto);
    sendResponse(res, { statusCode: 200, message: "Welcome aboard! Your staff account is active.", data });
});

export const authController = {
    signup,
    signin,
    adminSignin,
    forgotPassword,
    resetPassword,
    refreshAccessToken,
    logout,
    getStaffInvite,
    acceptStaffInvite,
}