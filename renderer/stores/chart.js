import Chart from 'chart.js/auto'
import 'chartjs-adapter-date-fns'
import { isBlowerField, isTargetField, isLidTransientField } from '../../field-names.mjs'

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

  function getOptions (index) {
    const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255]]

    const color = colors[index % colors.length]

    return {
      fill: false,
      backgroundColor: `rgba(${color[0]}, ${color[1]}, ${color[2]}, 0.1)`,
      borderColor: `rgba(${color[0]}, ${color[1]}, ${color[2]}, 0.9)`
    }
  }

  // the fields the colour rotation is for: a blower flag, an app target and a
  // lid transient each get their own styling and none of them burns a sensor
  // colour
  function isSensor (label) {
    return !isBlowerField(label) && !isTargetField(label) && !isLidTransientField(label)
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

  // where the app saw a lid transient: the same 0..1 axis the blower runs on,
  // because the two are read against each other - a band with the blower line
  // still on over it is the disagreement the worker reported. Stepped because
  // the flag is a state held between polls, not a value crossed through
  function lidTransientOptions () {
    return {
      yAxisID: 'blower-axis',
      order: 3,
      stepped: true,
      fill: 'start',
      borderWidth: 1,
      pointRadius: 0,
      backgroundColor: 'rgba(190, 40, 40, 0.16)',
      borderColor: 'rgba(160, 40, 40, 0.45)'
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

  // the color rotation is sensors only: blowers get their own axis and targets
  // their own line, neither burns a sensor color
  function sensorColorIndex () {
    let index = 0

    for (const dataset of chart.data.datasets) {
      if (isSensor(dataset.label)) index += 1
    }

    return index
  }

  emitter.on('chart:clear', () => {
    if (!chart) return

    chart.data.datasets = []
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
        const styling = isBlowerField(label)
          ? blowerOptions()
          : isLidTransientField(label)
            ? lidTransientOptions()
            : isTargetField(label)
              ? targetOptions()
              : getOptions(sensorColorIndex())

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
