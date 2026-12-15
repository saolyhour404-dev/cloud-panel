<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Relations\Pivot;

class ProjectDatabaseConnection extends Pivot
{
    use HasUuids;

    protected $table = 'project_database_connections';

    public $incrementing = false;

    protected $keyType = 'string';

    protected $fillable = ['project_id', 'database_instance_id', 'database_credential_id', 'env_prefix'];
}
