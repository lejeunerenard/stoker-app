import Chart from 'chart.js/auto'
import 'chartjs-adapter-date-fns'
import { isBlowerField, isTargetField, isStokerTargetField, isLidOpenField, STOKER_TARGET_FIELD_PREFIX } from '../../field-names.mjs'

export function chartStore (_, emitter) {
  let chart = null

  function initChart () {
    const canvas = document.querySelector('canvas')
    const ctx = canvas.getContext('2d')
    chart = new Chart(ctx, {
      type: 'line',
      data: {
        datasets: []
      },
      options: {
        tooltip: {
          mode: 'index',
          intersect: false
        },
        hover: {
          mode: 'nearest',
          intersect: true
        },
        scales: {
          x: {
            type: 'time'
          },
          y: {
            type: 'linear',
            position: 'left'
          },
          'blower-axis': {
            type: 'linear',
            position: 'right',
            display: false,
            min: 0,
            max: 1,
            grid: {
              display: false,
              drawOnChartArea: false
            },
            ticks: {
              display: false
            }
          }
        }
      }
    })
  }

  const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255]]

  // one rotation slot per sensor, held by name: a sensor's own series and the
  // stoker's target series for it are the same colour, whatever order the two
  // are created in
  const sensorColorSlots = new Map()

  function sensorColorIndex (sensorName) {
    let slot = sensorColorSlots.get(sensorName)
    if (slot === undefined) {
      slot = sensorColorSlots.size
      sensorColorSlots.set(sensorName, slot)
    }

    return slot
  }

  function sensorRgba (sensorName, alpha) {
    const color = colors[sensorColorIndex(sensorName) % colors.length]

    return `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${alpha})`
  }

  function getOptions (sensorName) {
    return {
      fill: false,
      backgroundColor: sensorRgba(sensorName, 0.1),
      borderColor: sensorRgba(sensorName, 0.9)
    }
  }

  function blowerOptions () {
    return {
      yAxisID: 'blower-axis',
      order: 1,
      clip: false,
      fill: 'start',
      borderWidth: 2,
      tension: 0,
      pointRadius: 0,
      backgroundColor: 'rgba(100, 116, 139, 0.08)',
      borderColor: 'rgba(71, 85, 105, 0.85)'
    }
  }

  // the lid run is a transient flag, not a temperature: it rides the blower's
  // hidden 0..1 axis, stepped so the interval's edges land on the polls that
  // opened and closed it, and the amber dashed line tells it apart from the
  // blower's slate band without competing with its fill
  function lidOptions () {
    return {
      yAxisID: 'blower-axis',
      order: 0,
      clip: false,
      stepped: true,
      fill: false,
      borderWidth: 2,
      borderDash: [2, 3],
      pointRadius: 0,
      borderColor: 'rgba(217, 119, 6, 0.9)'
    }
  }

  function targetOptions () {
    return {
      yAxisID: 'y',
      order: 2,
      stepped: true,
      borderWidth: 1,
      borderDash: [6, 4],
      pointRadius: 0,
      borderColor: 'rgba(71, 85, 105, 0.55)'
    }
  }

  function stokerTargetOptions (sensorName) {
    return {
      yAxisID: 'y',
      order: 3,
      hidden: true,
      stepped: true,
      borderWidth: 1,
      borderDash: [6, 4],
      pointRadius: 0,
      borderColor: sensorRgba(sensorName, 0.9)
    }
  }

  emitter.on('chart:clear', () => {
    if (!chart) return

    chart.data.datasets = []
    sensorColorSlots.clear()
    chart.update()
  })

  emitter.on('chart:render', (data, render = true) => {
    if (!chart) initChart()

    for (const [label, value] of Object.entries(data)) {
      // DB chunks deliver arrays of {x,y} points per label; single values
      // still accepted for non-DB callers
      const values = Array.isArray(value) ? value : [value]

      // TODO unbounded: every point ever streamed stays in the dataset and is
      // redrawn on each update (the hyperdb is the ledger this view could
      // window)
      let found = false
      for (let i = 0; i < chart.data.datasets.length; i++) {
        const dataset = chart.data.datasets[i]
        if (dataset.label === label) {
          found = true
          for (const value of values) {
            dataset.data.push(value)
          }
          break
        }
      }

      if (!found) {
        const styling = isLidOpenField(label)
          ? lidOptions()
          : isBlowerField(label)
            ? blowerOptions()
            : isStokerTargetField(label)
              ? stokerTargetOptions(label.slice(STOKER_TARGET_FIELD_PREFIX.length))
              : isTargetField(label)
                ? targetOptions()
                : getOptions(label)

        const opt = Object.assign({}, {
          label,
          data: values.slice(0),
          parsing: false
        }, styling)

        chart.data.datasets.push(opt)
      }
    }

    if (render) {
      chart.update()
    }
  })
}
