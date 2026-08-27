#!/usr/bin/env node

/**
 * Diagnostic script to help identify issues after multiple successful operations
 * Run this script to check system health and identify potential problems
 */

const http = require('http');

const BASE_URL = process.env.BACKEND_URL || 'http://localhost:5000';

async function checkEndpoint(endpoint) {
    return new Promise((resolve, reject) => {
        const url = `${BASE_URL}${endpoint}`;
        http.get(url, (res) => {
            let data = '';
            res.on('data', (chunk) => data += chunk);
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    resolve({ status: res.statusCode, data: json });
                } catch (e) {
                    resolve({ status: res.statusCode, data: data });
                }
            });
        }).on('error', (err) => {
            reject(err);
        });
    });
}

async function runDiagnostics() {
    console.log('🔍 Running system diagnostics...\n');
    
    try {
        // Check basic health
        console.log('1. Checking basic health...');
        const health = await checkEndpoint('/health');
        console.log(`   Status: ${health.status}`);
        console.log(`   System: ${health.data.system ? 'OK' : 'Missing system info'}`);
        console.log(`   Analysis Store: ${health.data.analysis?.storedAnalyses || 0} analyses stored\n`);
        
        // Check detailed status
        console.log('2. Checking detailed status...');
        const status = await checkEndpoint('/api/status');
        console.log(`   Status: ${status.status}`);
        console.log(`   Memory Usage: ${status.data.memory?.used || 'N/A'}MB / ${status.data.memory?.total || 'N/A'}MB`);
        console.log(`   Uptime: ${status.data.uptime || 'N/A'} seconds`);
        console.log(`   Analysis Store Size: ${status.data.analysisStore?.size || 0}/${status.data.analysisStore?.maxSize || 100}\n`);
        
        // Check if server is responsive
        console.log('3. Checking server responsiveness...');
        const startTime = Date.now();
        await checkEndpoint('/health');
        const responseTime = Date.now() - startTime;
        console.log(`   Response Time: ${responseTime}ms`);
        console.log(`   Responsiveness: ${responseTime < 1000 ? 'Good' : responseTime < 3000 ? 'Acceptable' : 'Slow'}\n`);
        
        // Recommendations
        console.log('📋 Recommendations:');
        
        if (status.data.analysisStore?.size > 80) {
            console.log('   ⚠️  Analysis store is getting full. Consider running cleanup.');
        }
        
        if (status.data.memory?.used > 500) {
            console.log('   ⚠️  High memory usage detected. Consider restarting the server.');
        }
        
        if (responseTime > 3000) {
            console.log('   ⚠️  Slow response time. Check server load and resources.');
        }
        
        if (health.status === 200 && status.status === 200) {
            console.log('   ✅ System appears healthy');
        } else {
            console.log('   ❌ System has issues - check logs');
        }
        
    } catch (error) {
        console.error('❌ Diagnostic failed:', error.message);
        console.log('\nPossible issues:');
        console.log('   - Server is not running');
        console.log('   - Wrong port or URL');
        console.log('   - Network connectivity issues');
    }
}

// Run diagnostics
runDiagnostics().catch(console.error); 