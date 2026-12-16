<?php

namespace App\Services\Modrinth;

use App\Exceptions\OperationException;

/**
 * User-facing Modrinth API / CDN failure. Extends OperationException so the
 * API renders it as a 422 JSON error with a clear message.
 */
class ModrinthException extends OperationException
{
    public function __construct(string $message, public readonly int $modrinthStatus = 0)
    {
        parent::__construct($message);
    }
}
