<?php

use Illuminate\Support\Facades\Schedule;

Schedule::command('cloud:poll')->everyMinute()->withoutOverlapping(5);
Schedule::command('cloud:sync-certificates')->everyMinute()->withoutOverlapping(5);
Schedule::command('cloud:backups:run')->everyFiveMinutes()->withoutOverlapping(30);
Schedule::command('cloud:prune')->dailyAt('03:30')->withoutOverlapping(60);
