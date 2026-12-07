/*
 * Test fixture only (not firmware): compiled for Cortex-R5 so the DWARF parser,
 * the simulator and the debug adapter have realistic symbols to work with.
 * Built by test/fixtures/build.sh with clang + ld.lld.
 */
#include <stdint.h>

#ifndef CORE_ID
#define CORE_ID 0
#endif

typedef enum { MODE_IDLE = 0, MODE_RUN = 1, MODE_FAULT = 7 } mode_t;

typedef struct {
    float kp;
    float ki;
    float integral;
} pid_t;

typedef struct {
    uint32_t ticks;
    int16_t current_mA;
    uint8_t flags;
    mode_t mode;
    pid_t pid;
    float speed_rpm;
    unsigned int enabled : 1;
    unsigned int dir : 2;
} motor_t;

volatile uint32_t g_counter;
volatile float g_sine;
volatile int32_t g_triangle = 5;
volatile double g_ramp;
volatile motor_t g_motor = { .pid = { 1.5f, 0.25f, 0.0f }, .mode = MODE_RUN, .enabled = 1 };
volatile int16_t g_samples[8];
volatile uint8_t *volatile g_ptr = (volatile uint8_t *)&g_samples[0];
const char g_name[] = "core-" "fixture";
volatile uint32_t g_core_id = CORE_ID;

/* Lives in tightly coupled memory (local ATCM address), tests the local->global map. */
__attribute__((section(".tcm_data"))) volatile uint32_t g_tcm_counter = 0x1234;

static float pid_step(volatile pid_t *p, float err)
{
    float out;
    p->integral += err * p->ki;
    out = err * p->kp + p->integral;
    return out;
}

static void update_samples(int32_t base)
{
    int i;
    for (i = 0; i < 8; i++) {
        g_samples[i] = (int16_t)(base + i);
    }
}

int main(void)
{
    uint32_t local_loops = 0;
    float out = 0.0f;
    while (1) {
        g_counter++;
        g_tcm_counter++;
        local_loops++;
        g_motor.ticks = g_counter;
        out = pid_step(&g_motor.pid, 1.0f - g_sine);
        g_motor.speed_rpm = out;
        update_samples(g_triangle);
        if (local_loops > 1000u) {
            local_loops = 0;
        }
    }
    return 0;
}

void _start(void)
{
    main();
}
