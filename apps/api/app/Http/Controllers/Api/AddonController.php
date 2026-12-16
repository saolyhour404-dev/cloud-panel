<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Services\AddonService;
use Illuminate\Http\JsonResponse;

class AddonController extends Controller
{
    public function index(): JsonResponse
    {
        return response()->json(['data' => AddonService::catalog()]);
    }
}
