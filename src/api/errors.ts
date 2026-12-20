/** An error with an HTTP status, thrown by API handlers and jobs and rendered by the API error handler. */
export class ApiError extends Error {
  constructor(
    public status: 400 | 404 | 409,
    public code: string,
    public detail?: string,
  ) {
    super(code);
    this.name = "ApiError";
  }
}
