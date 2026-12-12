if(CMAKE_SOURCE_DIR STREQUAL PROJECT_SOURCE_DIR)
    set_property(SOURCE "${CMAKE_SOURCE_DIR}/src/kernels/head/pruned_unembed.cu" APPEND PROPERTY COMPILE_OPTIONS "--pre-include=kernels/common/pdl.cuh")
endif()
