import type { Request, Response } from "express";
import AppError from "../../errors/AppError.js";
import catchAsync from "../../utils/catchAsync.js";
import sendResponse from "../../utils/sendResponse.js";
import { meService } from "./me.service.js";
import type { AddressDto, ChangePasswordDto, UpdatePreferencesDto, UpdateProfileDto } from "./me.validation.js";

const getMe = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Profile fetched", data: await meService.getMe(req.user.id) });
});
const updateMe = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Profile updated", data: await meService.updateMe(req.user.id, req.body as UpdateProfileDto) });
});
const changePassword = catchAsync(async (req: Request, res: Response) => {
  const dto = req.body as ChangePasswordDto;
  await meService.changePassword(req.user.id, dto.currentPassword, dto.newPassword);
  sendResponse(res, { statusCode: 200, message: "Password changed. Please sign in again on your other devices." });
});
const uploadAvatar = catchAsync(async (req: Request, res: Response) => {
  if (!req.file) throw new AppError("Please choose an image", 400);
  sendResponse(res, { statusCode: 200, message: "Avatar updated", data: await meService.uploadAvatar(req.user.id, req.file) });
});

const listAddresses = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Addresses fetched", data: await meService.listAddresses(req.user.id) });
});
const createAddress = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 201, message: "Address added", data: await meService.createAddress(req.user.id, req.body as AddressDto) });
});
const updateAddress = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Address updated", data: await meService.updateAddress(req.user.id, String(req.params.id), req.body as Partial<AddressDto>) });
});
const deleteAddress = catchAsync(async (req: Request, res: Response) => {
  await meService.deleteAddress(req.user.id, String(req.params.id));
  sendResponse(res, { statusCode: 200, message: "Address removed" });
});

const getPreferences = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Preferences fetched", data: await meService.getPreferences(req.user.id) });
});
const updatePreferences = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Preferences saved", data: await meService.updatePreferences(req.user.id, req.body as UpdatePreferencesDto) });
});

export const meController = { getMe, updateMe, changePassword, uploadAvatar, listAddresses, createAddress, updateAddress, deleteAddress, getPreferences, updatePreferences };
