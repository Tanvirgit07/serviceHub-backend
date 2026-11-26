import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import upload from "../../middlewares/upload.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { meController } from "./me.controller.js";
import { meValidation } from "./me.validation.js";

const meRouter = Router();
meRouter.use(authMiddleware); // every /me route needs a signed-in account (any role)

meRouter.get("/", meController.getMe);
meRouter.patch("/", validateRequest(meValidation.updateProfileSchema), meController.updateMe);
meRouter.patch("/password", validateRequest(meValidation.changePasswordSchema), meController.changePassword);
meRouter.post("/avatar", upload.single("avatar"), meController.uploadAvatar);

meRouter.get("/addresses", meController.listAddresses);
meRouter.post("/addresses", validateRequest(meValidation.createAddressSchema), meController.createAddress);
meRouter.patch("/addresses/:id", validateRequest(meValidation.updateAddressSchema), meController.updateAddress);
meRouter.delete("/addresses/:id", validateRequest(meValidation.addressParamSchema), meController.deleteAddress);

meRouter.get("/preferences", meController.getPreferences);
meRouter.patch("/preferences", validateRequest(meValidation.updatePreferencesSchema), meController.updatePreferences);

export default meRouter;
