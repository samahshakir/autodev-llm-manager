import { Pool } from '@neondatabase/serverless';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Background Automation Service
 * Runs continuously (24/7) independent of the web browser
 * 
 * This service:
 * 1. Reads automation settings from the database
 * 2. Checks if automation is enabled
 * 3. Runs scheduled tasks at appropriate times
 * 4. Persists state back to the database
 * 
 * Usage: node scripts/automationService.mjs
 * For production: Use PM2, systemd, or Docker
 */

const DB_CONNECTION_STRING = process.env.DATABASE_URL || 
  'postgresql://neondb_owner:npg_KiabO3tSqn5J@ep-bitter-butterfly-ahqu277q-pooler.c-3.us-east-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require';

const CHECK_INTERVAL = 60000; // Check every minute
const HEALTH_CHECK_INTERVAL = 300000; // Health check every 5 minutes

let isRunning = false;
let checkCount = 0;
let successfulRuns = 0;
let failedRuns = 0;
const startTime = new Date();

/**
 * Get automation enabled status from database
 */
async function getAutomationEnabled(pool) {
  try {
    const result = await pool.query(
      'SELECT value FROM settings WHERE key = $1',
      ['AUTOMATION_ENABLED']
    );
    return result.rows.length > 0 && result.rows[0].value === 'true';
  } catch (error) {
    console.error('Error reading automation status:', error);
    return false;
  }
}

/**
 * Get next scheduled run time
 */
async function getNextRunTime(pool) {
  try {
    const result = await pool.query(
      'SELECT value FROM settings WHERE key = $1',
      ['NEXT_RUN_TIME']
    );
    if (result.rows.length === 0 || result.rows[0].value === 'null') {
      return null;
    }
    return parseInt(result.rows[0].value, 10);
  } catch (error) {
    console.error('Error reading next run time:', error);
    return null;
  }
}

/**
 * Save next run time to database
 */
async function saveNextRunTime(pool, timestamp) {
  try {
    const value = timestamp ? String(timestamp) : 'null';
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      ['NEXT_RUN_TIME', value]
    );
  } catch (error) {
    console.error('Error saving next run time:', error);
  }
}

/**
 * Get tasks that need to be run
 */
async function getPendingTasks(pool) {
  try {
    const result = await pool.query(`
      SELECT t.*, p.id as project_id, p.automation_enabled
      FROM tasks t
      JOIN projects p ON t.project_id = p.id
      WHERE p.automation_enabled = true
        AND t.status = 'PENDING'
      ORDER BY t.day_offset ASC
      LIMIT 5
    `);
    return result.rows;
  } catch (error) {
    console.error('Error fetching pending tasks:', error);
    return [];
  }
}

/**
 * Log automation event
 */
function log(level, message) {
  const timestamp = new Date().toISOString();
  const prefix = `[${timestamp}] [${level}]`;
  console.log(`${prefix} ${message}`);
}

/**
 * Health check and status logging
 */
async function healthCheck(pool) {
  try {
    await pool.query('SELECT 1');
    const uptime = Math.floor((new Date() - startTime) / 1000);
    const uptimeStr = `${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m`;
    
    log('INFO', `Health Check - Uptime: ${uptimeStr}, Checks: ${checkCount}, Success: ${successfulRuns}, Failed: ${failedRuns}`);
  } catch (error) {
    log('ERROR', `Health check failed: ${error.message}`);
  }
}

/**
 * Main automation loop
 */
async function runAutomationCheck() {
  const pool = new Pool({ connectionString: DB_CONNECTION_STRING });

  try {
    if (isRunning) {
      log('WARN', 'Previous check still running, skipping...');
      return;
    }

    isRunning = true;
    checkCount++;

    // Check if automation is enabled
    const enabled = await getAutomationEnabled(pool);

    if (!enabled) {
      // log('DEBUG', 'Automation is disabled');
      return; // Silent if disabled
    }

    log('INFO', 'Automation enabled, checking for tasks...');

    // Get next run time
    const nextRunTime = await getNextRunTime(pool);
    const now = Date.now();

    if (nextRunTime && now < nextRunTime) {
      const waitTime = Math.floor((nextRunTime - now) / 1000);
      log('INFO', `Next run scheduled in ${waitTime}s at ${new Date(nextRunTime).toISOString()}`);
      return;
    }

    // Get pending tasks
    const pendingTasks = await getPendingTasks(pool);

    if (pendingTasks.length === 0) {
      log('INFO', 'No pending tasks found');
      // Schedule next check for 2 minutes from now
      const nextCheck = Date.now() + 120000;
      await saveNextRunTime(pool, nextCheck);
      return;
    }

    log('INFO', `Found ${pendingTasks.length} pending task(s)`);

    // Log task details
    for (const task of pendingTasks) {
      log('INFO', `  - Task: ${task.title} (ID: ${task.id})`);
    }

    // Schedule next run for 2 minutes from now
    const nextCheck = Date.now() + 120000;
    await saveNextRunTime(pool, nextCheck);

    successfulRuns++;
    log('INFO', 'Automation check completed successfully');

  } catch (error) {
    failedRuns++;
    log('ERROR', `Automation check failed: ${error.message}`);
  } finally {
    isRunning = false;
    await pool.end();
  }
}

/**
 * Start the service
 */
async function startService() {
  log('INFO', '╔════════════════════════════════════════════════════════════╗');
  log('INFO', '║     AutoDev Background Automation Service (24/7)          ║');
  log('INFO', '╚════════════════════════════════════════════════════════════╝');
  log('INFO', `Check interval: ${CHECK_INTERVAL / 1000}s`);
  log('INFO', `Database: ${DB_CONNECTION_STRING.split('@')[1]?.split('/')[0] || 'Unknown'}`);
  log('INFO', 'Starting automation service...');

  // Initial check
  await runAutomationCheck();

  // Set up regular checks
  const checkInterval = setInterval(() => {
    runAutomationCheck();
  }, CHECK_INTERVAL);

  // Health check every 5 minutes
  const healthInterval = setInterval(async () => {
    const pool = new Pool({ connectionString: DB_CONNECTION_STRING });
    await healthCheck(pool);
    await pool.end();
  }, HEALTH_CHECK_INTERVAL);

  // Graceful shutdown
  const shutdown = async () => {
    log('INFO', 'Shutting down automation service...');
    clearInterval(checkInterval);
    clearInterval(healthInterval);
    log('INFO', 'Service stopped');
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  log('INFO', '✓ Service started successfully');
  log('INFO', 'Automation service is running. Press Ctrl+C to stop.');
}

// Start the service
startService().catch((error) => {
  log('FATAL', `Failed to start service: ${error.message}`);
  process.exit(1);
});
