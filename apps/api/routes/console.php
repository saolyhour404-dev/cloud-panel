<?php

use App\Services\ScheduledTaskService;
use App\Services\UptimeMonitorService;
use Illuminate\Support\Facades\Schedule;

Schedule::command('cloud:poll')->everyMinute()->withoutOverlapping(5);
Schedule::command('cloud:sync-certificates')->everyMinute()->withoutOverlapping(5);
Schedule::command('cloud:backups:run')->everyFiveMinutes()->withoutOverlapping(30);
Schedule::command('cloud:prune')->dailyAt('03:30')->withoutOverlapping(60);
Schedule::call(fn () => app(UptimeMonitorService::class)->checkDue())->name('cloud:uptime')->everyMinute()->withoutOverlapping(5);
Schedule::call(fn () => app(ScheduledTaskService::class)->runDue())->name('cloud:scheduled-tasks')->everyMinute()->withoutOverlapping(5);
