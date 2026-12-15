<?php

namespace App\Services\Agent;

use RuntimeException;

class AgentException extends RuntimeException
{
    public function __construct(
        string $message,
        public readonly int $status = 0,
        public readonly ?string $errorCode = null,
        public readonly string $logs = '',
        public readonly array $details = [],
    ) {
        parent::__construct($message);
    }
}
