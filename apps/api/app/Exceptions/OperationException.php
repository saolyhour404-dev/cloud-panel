<?php

namespace App\Exceptions;

use RuntimeException;

/** A user-facing infrastructure/business operation error (rendered as HTTP 422). */
class OperationException extends RuntimeException {}
