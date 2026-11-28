class AppError extends Error{
    statusCode: number;
    /** optional machine-readable reason (e.g. "DUPLICATE_BOOKING") so a client can react without parsing the message */
    code?: string;

    constructor(message: string, statusCode: number, code?: string) {
        super(message);
        this.statusCode = statusCode;
        this.code = code;

        Error.captureStackTrace(this, this.constructor)
    }
}

export default AppError;