'use strict';

class AppError extends Error {
  constructor(status, message, code = 'request_error') {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}

module.exports = { AppError };
